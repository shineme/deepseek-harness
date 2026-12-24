/**
 * Multi-LLM and multi-model failover polling middleware, one-shot content
 * refusal fallback, runtime status service, and automatic upstream model
 * discovery for DeepSeek Harness.
 *
 * @module @deepseek-ai/dsh-llm-failover
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {
  Agent,
  ModelSelection,
  PreStepDecision,
  RequestFinishAction,
  RequestFinishPayload,
} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials/types'
import type { GenerateOptions, LlmFailure, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { Config, snapshotConfig } from './config.ts'
import {
  extractHttpStatus,
  hasRefusalFallback,
  isContentRefusal,
  isContextWindowExceeded,
  shouldFailover,
} from './matcher.ts'
import { activePoolOf, FailoverPool, targetKeyOf, type AttemptCandidate } from './pool.ts'
import { FailoverStatsTracker } from './stats.ts'
import { UpstreamModelPuller } from './upstream-puller.ts'
import type {
  AdoptUpstreamModelResult,
  FailoverRuntimeStatus,
  FailoverSettings,
  ProviderUpstreamModelsSnapshot,
  PulledUpstreamModel,
  RefusalFallbackSettings,
} from './types.ts'

export {
  Config,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_MAX_TARGETS,
  DEFAULT_MODEL_REFRESH_INTERVAL_MS,
  DEFAULT_TRIGGER_CODES,
  DEFAULT_TRIGGER_STATUSES,
  MAX_COOLDOWN_MS,
  MAX_TARGETS_LIMIT,
  snapshotConfig,
} from './config.ts'
export type { FailoverTargetConfig, RefusalFallbackConfig } from './config.ts'
export {
  extractHttpStatus,
  hasRefusalFallback,
  isContentRefusal,
  isContextWindowExceeded,
  shouldFailover,
} from './matcher.ts'
export { activePoolOf, effectiveCooldownMs, FailoverPool, MAX_RECENT_EVENTS, targetKeyOf } from './pool.ts'
export type { AttemptCandidate } from './pool.ts'
export {
  FailoverStatsTracker,
  MAX_ERROR_REASON_STATS,
  MAX_ERROR_SAMPLE_LENGTH,
  MAX_MODEL_CALL_STATS,
} from './stats.ts'
export type { ModelCallOutcome, ModelCallRole } from './stats.ts'
export { buildListingUrl, parseUpstreamModelsPayload, UpstreamModelPuller } from './upstream-puller.ts'
export type { UpstreamPullerOptions } from './upstream-puller.ts'
export type * from './types.ts'

interface StreamRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Legacy DSH <=0.3.0-rc.4 `agent/request-error` payload shape. */
interface LegacyAgentRequestErrorPayload {
  readonly agent: {
    readonly session: { readonly id: string }
    readonly model: { current(): StreamRoute | undefined }
  }
  readonly turn: number
  readonly step: number
  readonly provider: string
  readonly failure: LlmFailure
  readonly retryPolicy: unknown
  readonly signal: AbortSignal
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Failover polling status, health reset, and upstream model discovery service. */
    llmFailover: LlmFailoverService
  }
  interface Events {
    /** Legacy DSH <=0.3.0-rc.4 request-error waterfall replaced by `agent/request-finish` in 0.3.0-rc.5. */
    'agent/request-error'(
      payload: LegacyAgentRequestErrorPayload,
      next: () => Promise<RequestFinishAction>,
    ): Promise<RequestFinishAction>
  }
}

/** Non-serializable hooks used to make timing and transport deterministic in tests. */
export interface FailoverInternals {
  /** Custom `fetch` used when pulling upstream `/models` endpoints. */
  readonly fetch?: typeof globalThis.fetch
  /** Clock callback in epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number
  /** Disable initial background upstream pull on service startup (defaults to `true`). */
  readonly autoPullOnStart?: boolean
  /** Debounce interval in milliseconds for adapter/credential update pulls (defaults to 500). */
  readonly pullDebounceMs?: number
}

interface PendingRefusalOverride {
  readonly fromProvider: string
  readonly fromModel: string
  readonly failure: LlmFailure
  readonly fallback: RefusalFallbackSettings
  readonly rewindRoundRobin?: number
}

interface PendingContextOverride {
  readonly fromProvider: string
  readonly fromModel: string
  readonly failure: LlmFailure
  readonly candidate: AttemptCandidate
}

interface OptionalToolResultPruner {
  pruneSession?(session: unknown): unknown
}

interface OptionalCompactionEngine {
  compactIfNeeded?(agent: unknown, trigger: 'pressure' | 'context-overflow', signal: AbortSignal): Promise<unknown>
}

interface OptionalTokenMeter {
  measure?(session: unknown, header?: unknown): { readonly totalTokens: number }
}

const DEFAULT_PULL_DEBOUNCE_MS = 500
const MAX_RETRIED_REFUSAL_STEPS = 200
const SESSION_REFUSAL_TTL_MS = 30_000
const DEFAULT_COMPACTION_HEADROOM_TOKENS = 65_536
const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.8

/**
 * Determine whether a chunk carries non-empty visible/tool output that cannot
 * be silently discarded before inline failover or refusal substitution.
 * Leading `block-start`, `usage`, and empty text/reasoning deltas are buffered
 * until a real visible chunk arrives.
 */
function hasVisibleOutput(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case 'finish':
    case 'usage':
    case 'block-start':
      return false
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text.length > 0
    case 'tool-call-delta':
      return true
    case 'block-end': {
      const block = chunk.block
      if (block.type === 'text') return block.text.length > 0
      if (block.type === 'reasoning') return block.text.length > 0
      return true
    }
    default:
      return true
  }
}

/**
 * Extract structured failure facts from an exception thrown directly by an
 * adapter or downstream `llm/stream` listener.
 */
function normalizeThrownFailure(error: unknown): LlmFailure {
  if (typeof error === 'object' && error !== null) {
    const embedded = Reflect.get(error, 'failure')
    if (
      typeof embedded === 'object'
      && embedded !== null
      && typeof Reflect.get(embedded, 'code') === 'string'
      && typeof Reflect.get(embedded, 'message') === 'string'
    ) {
      return embedded as LlmFailure
    }
    const rawMessage = Reflect.get(error, 'message')
    const rawCode = Reflect.get(error, 'code')
    const rawStatus = Reflect.get(error, 'status')
    const message = typeof rawMessage === 'string' && rawMessage.length > 0
      ? rawMessage
      : String(error)
    const code = typeof rawCode === 'string' && rawCode.length > 0
      ? rawCode
      : 'UNKNOWN'
    const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
      ? rawStatus
      : extractHttpStatus({ code, message })
    return {
      code,
      message,
      ...status === undefined ? {} : { status },
    }
  }
  const message = typeof error === 'string' && error.length > 0 ? error : String(error)
  const status = extractHttpStatus({ code: 'UNKNOWN', message })
  return {
    code: 'UNKNOWN',
    message,
    ...status === undefined ? {} : { status },
  }
}

/**
 * Check whether two route descriptors target the same provider, model, and
 * optional reasoning effort.
 */
function isSameRoute(
  left: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string },
  right: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string },
): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? '') === (right.reasoningEffort ?? '')
}

/**
 * Strip provider-specific `replayState` when returning a `finish` chunk from a
 * substituted route so subsequent turns back on the original model stay clean.
 */
function sanitizeSwitchedFinish(chunk: StreamChunk, switchedRoute: boolean): StreamChunk {
  if (!switchedRoute || chunk.type !== 'finish' || chunk.replayState === undefined) {
    return chunk
  }
  const { replayState: _dropped, ...withoutReplay } = chunk
  return withoutReplay
}

/**
 * Build a one-shot dispatch candidate for the configured refusal fallback model.
 */
function buildRefusalCandidate(fallback: RefusalFallbackSettings): AttemptCandidate {
  return {
    key: targetKeyOf(fallback.provider, fallback.model, fallback.reasoningEffort),
    provider: fallback.provider,
    model: fallback.model,
    ...fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort },
    useNext: false,
  }
}

/**
 * Build a shallow rewritten request targeting a fallback or rotated candidate.
 * Never mutates `options` because loop requests arrive deep-frozen.
 * Strips inherited `reasoningEffort` when changing provider/model unless the
 * candidate declares its own override, preventing `UNSUPPORTED_REASONING_EFFORT`.
 */
function rewriteRequestOptions(
  options: GenerateOptions,
  candidate: AttemptCandidate,
): GenerateOptions {
  const sameRoute = options.provider === candidate.provider && options.model === candidate.model
  const base: GenerateOptions = {
    ...options,
    provider: candidate.provider,
    model: candidate.model,
  }
  if (candidate.reasoningEffort !== undefined) {
    return {
      ...base,
      reasoningEffort: candidate.reasoningEffort as NonNullable<GenerateOptions['reasoningEffort']>,
    }
  }
  if (!sameRoute) {
    const { reasoningEffort: _dropped, ...withoutEffort } = base
    return withoutEffort
  }
  return base
}

/**
 * Failover polling and upstream model discovery service (`ctx.llmFailover`).
 * Intercepts `llm/stream` calls to rotate through configured LLM provider/model
 * targets on matching upstream failures (for example HTTP 429, 500, and 403),
 * and performs one-shot substitution when an upstream route refuses under
 * content safety or moderation before returning to the original model.
 */
export class LlmFailoverService extends TypertRemoteService {
  static inject = ['llm']
  static Config = Config

  private readonly pool = new FailoverPool()
  private readonly stats: FailoverStatsTracker
  private readonly puller: UpstreamModelPuller
  private readonly now: () => number
  private readonly autoPullOnStart: boolean
  private readonly pullDebounceMs: number
  private readonly internalDispatches = new WeakSet<GenerateOptions>()
  private readonly pendingMidStreamRefusal = new WeakMap<AbortSignal, PendingRefusalOverride>()
  private readonly pendingMidStreamRefusalBySession = new Map<string, { readonly override: PendingRefusalOverride; readonly expiresAt: number }>()
  private readonly pendingContextFallback = new WeakMap<AbortSignal, PendingContextOverride>()
  private readonly pendingContextFallbackBySession = new Map<string, { readonly override: PendingContextOverride; readonly expiresAt: number }>()
  private readonly lastStreamRouteBySignal = new WeakMap<AbortSignal, StreamRoute>()
  private readonly midStreamRefusalRetriedSteps = new Set<string>()
  private refreshTimer: ReturnType<typeof setInterval> | undefined
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private currentRefreshIntervalMs = 0
  private disposed = false

  /**
   * @param ctx - Host plugin context carrying `llm`.
   * @param config - live volatile failover configuration.
   * @param internals - optional non-serializable transport and clock hooks.
   */
  constructor(
    ctx: Context,
    private readonly config: Config,
    internals: FailoverInternals = {},
  ) {
    super(ctx, 'llmFailover', { namespace: 'llmFailover' })
    this.now = internals.now ?? Date.now
    this.stats = new FailoverStatsTracker(this.now())
    this.autoPullOnStart = internals.autoPullOnStart ?? true
    this.pullDebounceMs = internals.pullDebounceMs ?? DEFAULT_PULL_DEBOUNCE_MS
    this.puller = new UpstreamModelPuller(ctx, {
      ...internals.fetch === undefined ? {} : { fetch: internals.fetch },
      now: this.now,
      onUpdate: () => { this.emitStatusUpdated() },
    })
  }

  protected [Service.init](): void {
    const ctx = this.ctx
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'llm-failover: settings policy')
    })
    ctx.inject(['agents'], (child) => {
      const disposePreStep = child.on(
        'agent/pre-step',
        (payload, next) => this.handleAgentPreStep(payload, next),
        true,
      )
      const disposeRequestFinish = child.on(
        'agent/request-finish',
        (payload, next) => this.handleAgentRequestFinish(payload, next),
      )
      const disposeLegacyRequestError = child.on(
        'agent/request-error',
        (payload, next) => this.handleLegacyAgentRequestError(payload, next),
      )
      child.effect(() => () => {
        disposePreStep()
        disposeRequestFinish()
        disposeLegacyRequestError()
      }, 'llm-failover: agent step and refusal hooks')
    })

    const disposeStream = ctx.on('llm/stream', (options, next) => this.handleStream(options, next))
    const disposeAdapters = ctx.on('llm/adapters-updated', () => { this.scheduleDebouncedPull() })
    const disposeCredentials = ctx.on('credentials/reference-updated', () => { this.scheduleDebouncedPull() })
    const disposeVolatile = ctx.on('loader/volatile-update', () => { this.syncRefreshTimer() })

    this.syncRefreshTimer()
    if (this.autoPullOnStart && snapshotConfig(this.config).autoPullModels) {
      this.triggerBackgroundPull(false)
    }

    ctx.effect(() => () => {
      this.disposed = true
      disposeStream()
      disposeAdapters()
      disposeCredentials()
      disposeVolatile()
      if (this.refreshTimer !== undefined) {
        clearInterval(this.refreshTimer)
        this.refreshTimer = undefined
      }
      if (this.debounceTimer !== undefined) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = undefined
      }
      this.puller.dispose()
    }, 'llm-failover: lifecycle cleanup')
  }

  private emitStatusUpdated(): void {
    if (this.disposed) return
    try {
      this.ctx.emit('llm-failover/status-updated')
    } catch (_listenerError) {
      // Status notifications are best-effort and must not disrupt streaming or pulling.
    }
  }

  private syncRefreshTimer(): void {
    if (this.disposed) return
    const settings = snapshotConfig(this.config)
    const desiredInterval = settings.autoPullModels && settings.modelRefreshIntervalMs > 0
      ? settings.modelRefreshIntervalMs
      : 0
    if (desiredInterval === this.currentRefreshIntervalMs && (desiredInterval === 0 || this.refreshTimer !== undefined)) {
      return
    }
    if (this.refreshTimer !== undefined) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = undefined
    }
    this.currentRefreshIntervalMs = desiredInterval
    if (desiredInterval > 0) {
      this.refreshTimer = setInterval(() => {
        this.triggerBackgroundPull(true)
      }, desiredInterval)
      this.refreshTimer.unref()
    }
  }

  private scheduleDebouncedPull(): void {
    if (this.disposed || !snapshotConfig(this.config).autoPullModels) return
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      this.triggerBackgroundPull(true)
    }, this.pullDebounceMs)
    this.debounceTimer.unref()
  }

  private triggerBackgroundPull(force: boolean): void {
    if (this.disposed) return
    const settings = snapshotConfig(this.config)
    const configuredProviders = settings.targets
      .map(target => target.provider)
      .filter(provider => provider.length > 0)
    const providers = new Set<string>(configuredProviders)
    if (settings.refusalFallback.provider.length > 0) {
      providers.add(settings.refusalFallback.provider)
    }
    for (const info of this.ctx.llm.listProviders()) providers.add(info.id)
    if (providers.size === 0) return
    void this.puller.pullAll({ providers: [...providers], force }).catch((error: unknown) => {
      this.ctx.logger.warn('llm-failover: background upstream model pull failed: %o', error)
    })
  }

  private handleMidStreamRefusalFailure(
    params: {
      readonly sessionId: string
      readonly turn: number
      readonly step: number
      readonly route: StreamRoute
      readonly failure: LlmFailure
      readonly signal: AbortSignal
    },
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    const settings = snapshotConfig(this.config)
    if (!settings.enabled || !hasRefusalFallback(settings)) return next()
    if (!isContentRefusal(params.failure, settings, params.signal)) return next()
    if (isSameRoute(params.route, settings.refusalFallback)) return next()

    const stepKey = `${params.sessionId}:${String(params.turn)}:${String(params.step)}`
    if (this.midStreamRefusalRetriedSteps.has(stepKey)) return next()
    if (this.midStreamRefusalRetriedSteps.size >= MAX_RETRIED_REFUSAL_STEPS) {
      const oldest = this.midStreamRefusalRetriedSteps.values().next()
      if (!oldest.done) this.midStreamRefusalRetriedSteps.delete(oldest.value)
    }
    this.midStreamRefusalRetriedSteps.add(stepKey)

    const override: PendingRefusalOverride = {
      fromProvider: params.route.provider,
      fromModel: params.route.model,
      failure: params.failure,
      fallback: settings.refusalFallback,
    }
    this.pendingMidStreamRefusal.set(params.signal, override)
    if (params.sessionId.length > 0) {
      this.pendingMidStreamRefusalBySession.set(params.sessionId, {
        override,
        expiresAt: this.now() + SESSION_REFUSAL_TTL_MS,
      })
    }
    this.ctx.logger.warn(
      'llm-failover: mid-stream refusal on %s/%s (%s); retrying step once via %s/%s',
      params.route.provider,
      params.route.model,
      params.failure.code,
      settings.refusalFallback.provider,
      settings.refusalFallback.model,
    )
    return Promise.resolve({ kind: 'retry' })
  }

  private handleAgentRequestFinish(
    payload: RequestFinishPayload,
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    if (payload.reason.kind !== 'error') return next()
    return this.handleMidStreamRefusalFailure({
      sessionId: payload.agent.session.id,
      turn: payload.turn,
      step: payload.step,
      route: payload.config,
      failure: payload.reason.failure,
      signal: payload.signal,
    }, next)
  }

  private handleLegacyAgentRequestError(
    payload: LegacyAgentRequestErrorPayload,
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    const recorded = this.lastStreamRouteBySignal.get(payload.signal)
    let route: StreamRoute
    if (recorded !== undefined) {
      route = recorded
    } else {
      const current = payload.agent.model.current()
      if (current !== undefined) {
        route = {
          provider: current.provider,
          model: current.model,
          ...current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort },
        }
      } else {
        route = { provider: payload.provider, model: '' }
      }
    }
    return this.handleMidStreamRefusalFailure({
      sessionId: payload.agent.session.id,
      turn: payload.turn,
      step: payload.step,
      route,
      failure: payload.failure,
      signal: payload.signal,
    }, next)
  }

  private async resolveContextWindow(provider: string, model: string, signal?: AbortSignal): Promise<number | undefined> {
    try {
      const info = await this.ctx.llm.resolveModelInfo(provider, model, signal)
      const windowSize = info.context?.contextWindow
      if (typeof windowSize === 'number' && Number.isFinite(windowSize) && windowSize > 0) {
        return windowSize
      }
    } catch {
      // Fall through to upstream cache lookup.
    }
    const cached = this.puller.getCache()[provider]?.models.find(item => item.id === model)?.contextWindow
    return typeof cached === 'number' && Number.isFinite(cached) && cached > 0 ? cached : undefined
  }

  private async findLargerContextFallback(
    current: Readonly<ModelSelection>,
    settings: FailoverSettings,
    requiredTokens: number | undefined,
    currentWindow: number | undefined,
    signal: AbortSignal,
  ): Promise<AttemptCandidate | undefined> {
    const now = this.now()
    const poolTargets = activePoolOf(settings)
    const candidates: AttemptCandidate[] = []
    const seen = new Set<string>()
    const addCandidate = (provider: string, model: string, reasoningEffort?: string, targetId?: string): void => {
      if (provider.length === 0 || model.length === 0) return
      if (provider === current.provider && model === current.model) return
      const key = targetKeyOf(provider, model, reasoningEffort)
      if (seen.has(key) || this.pool.isCoolingDown(key, now)) return
      seen.add(key)
      candidates.push({
        key,
        provider,
        model,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
        ...targetId === undefined ? {} : { targetId },
        useNext: false,
      })
    }

    for (const target of poolTargets) {
      addCandidate(target.provider, target.model, target.reasoningEffort, target.id)
    }
    if (hasRefusalFallback(settings)) {
      addCandidate(
        settings.refusalFallback.provider,
        settings.refusalFallback.model,
        settings.refusalFallback.reasoningEffort,
      )
    }

    let best: { readonly candidate: AttemptCandidate; readonly contextWindow: number } | undefined
    for (const candidate of candidates) {
      if (signal.aborted) return undefined
      const windowSize = await this.resolveContextWindow(candidate.provider, candidate.model, signal)
      if (windowSize === undefined) continue
      if (currentWindow !== undefined && windowSize <= currentWindow) continue
      if (requiredTokens !== undefined && windowSize <= requiredTokens) continue
      if (best === undefined || windowSize > best.contextWindow) {
        best = { candidate, contextWindow: windowSize }
      }
    }
    return best?.candidate
  }

  private async handleAgentPreStep(
    payload: {
      readonly agent: Agent
      readonly messages: UserMessage[]
      readonly turn: number
      readonly step: number
      readonly signal: AbortSignal
      readonly modelSelection: Readonly<ModelSelection>
    },
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const settings = snapshotConfig(this.config)
    if (!settings.enabled || payload.signal.aborted) return next()

    const { agent, signal, modelSelection } = payload
    const previousHeader = agent.session.requestHeader()
    const isModelSwitch = previousHeader !== undefined
      && previousHeader.config.provider.length > 0
      && previousHeader.config.model.length > 0
      && (previousHeader.config.provider !== modelSelection.provider
        || previousHeader.config.model !== modelSelection.model)

    const pruner = this.ctx.get('toolResultPruner' as never) as OptionalToolResultPruner | undefined
    const compaction = this.ctx.get('compaction' as never) as OptionalCompactionEngine | undefined
    const meter = this.ctx.get('tokenMeter' as never) as OptionalTokenMeter | undefined

    let targetWindow: number | undefined
    let proposedHeader: unknown
    let aggressiveCompactionAttempted = false

    if (isModelSwitch) {
      targetWindow = await this.resolveContextWindow(modelSelection.provider, modelSelection.model, signal)
      if (targetWindow !== undefined && typeof meter?.measure === 'function') {
        const nextConfig = { ...previousHeader.config, provider: modelSelection.provider, model: modelSelection.model }
        const { adapterDefaults: _ignored, ...restHeader } = previousHeader
        proposedHeader = { ...restHeader, config: nextConfig }
        const safeThreshold = Math.max(
          1,
          Math.min(
            Math.floor(targetWindow * DEFAULT_COMPACTION_THRESHOLD_RATIO),
            targetWindow - DEFAULT_COMPACTION_HEADROOM_TOKENS,
          ),
        )
        let currentTokens = meter.measure(agent.session, proposedHeader).totalTokens
        if (currentTokens >= safeThreshold) {
          try {
            pruner?.pruneSession?.(agent.session)
            currentTokens = meter.measure(agent.session, proposedHeader).totalTokens
          } catch (pruneError: unknown) {
            this.ctx.logger.warn('llm-failover: pre-switch tool pruning failed: %o', pruneError)
          }
        }
        if (currentTokens >= safeThreshold && typeof compaction?.compactIfNeeded === 'function') {
          aggressiveCompactionAttempted = true
          this.ctx.logger.warn(
            'llm-failover: switching to %s/%s (%d estimated tokens >= %d); running aggressive full-surface compaction',
            modelSelection.provider,
            modelSelection.model,
            currentTokens,
            safeThreshold,
          )
          try {
            await compaction.compactIfNeeded(agent, 'context-overflow', signal)
          } catch (compactError: unknown) {
            if (signal.aborted) throw compactError
            this.ctx.logger.warn('llm-failover: pre-switch aggressive compaction failed: %o', compactError)
          }
        }
      }
    }

    try {
      return await next()
    } catch (error: unknown) {
      if (signal.aborted) throw error
      const failure = normalizeThrownFailure(error)
      if (!isContextWindowExceeded(failure, signal)) throw error

      // If aggressive compaction has not yet run (e.g. tokenMeter unavailable), try once now.
      if (!aggressiveCompactionAttempted && typeof compaction?.compactIfNeeded === 'function') {
        try {
          pruner?.pruneSession?.(agent.session)
          await compaction.compactIfNeeded(agent, 'context-overflow', signal)
        } catch (compactError: unknown) {
          if (signal.aborted) throw compactError
          this.ctx.logger.warn('llm-failover: fallback aggressive compaction failed: %o', compactError)
        }
      }

      if (targetWindow === undefined) {
        targetWindow = await this.resolveContextWindow(modelSelection.provider, modelSelection.model, signal)
      }
      const estimatedTokens = typeof meter?.measure === 'function'
        ? meter.measure(agent.session, proposedHeader).totalTokens
        : undefined

      const largerCandidate = await this.findLargerContextFallback(
        modelSelection,
        settings,
        estimatedTokens,
        targetWindow,
        signal,
      )
      if (largerCandidate === undefined) throw error

      const override: PendingContextOverride = {
        fromProvider: modelSelection.provider,
        fromModel: modelSelection.model,
        failure,
        candidate: largerCandidate,
      }
      this.pendingContextFallback.set(signal, override)
      if (agent.session.id.length > 0) {
        this.pendingContextFallbackBySession.set(agent.session.id, {
          override,
          expiresAt: this.now() + SESSION_REFUSAL_TTL_MS,
        })
      }
      this.ctx.logger.warn(
        'llm-failover: %s/%s failed compaction (%s); automatically routing step to larger-context target %s/%s',
        modelSelection.provider,
        modelSelection.model,
        failure.code,
        largerCandidate.provider,
        largerCandidate.model,
      )
      return { kind: 'enter', messages: payload.messages }
    }
  }

  private consumePendingContextFallback(options: GenerateOptions): PendingContextOverride | undefined {
    const sessionKey = options.sessionId === undefined ? '' : String(options.sessionId)
    if (options.signal !== undefined) {
      const bySignal = this.pendingContextFallback.get(options.signal)
      if (bySignal !== undefined) {
        this.pendingContextFallback.delete(options.signal)
        if (sessionKey.length > 0) this.pendingContextFallbackBySession.delete(sessionKey)
        return bySignal
      }
    }
    if (sessionKey.length > 0) {
      const bySession = this.pendingContextFallbackBySession.get(sessionKey)
      if (bySession !== undefined) {
        this.pendingContextFallbackBySession.delete(sessionKey)
        if (this.now() <= bySession.expiresAt) {
          return bySession.override
        }
      }
    }
    return undefined
  }

  private async * executeContextOverride(
    options: GenerateOptions,
    override: PendingContextOverride,
  ): AsyncGenerator<StreamChunk> {
    const { candidate } = override
    this.stats.recordRequest(false)
    this.stats.recordModelCallStart(candidate.provider, candidate.model, 'failover', this.now())
    const rewritten = rewriteRequestOptions(options, candidate)
    this.internalDispatches.add(rewritten)
    const stream = this.ctx.llm.stream(rewritten)
    const iterator = stream[Symbol.asyncIterator]()
    const switchedRoute = candidate.provider !== options.provider || candidate.model !== options.model
    let completed = false
    try {
      while (true) {
        const item = await iterator.next()
        if (item.done) {
          completed = true
          break
        }
        const chunk = item.value
        if (chunk.type === 'finish') {
          completed = true
          const timestamp = this.now()
          const switchStatus = extractHttpStatus(override.failure)
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            if (chunk.reason.kind === 'error') {
              const errStatus = extractHttpStatus(chunk.reason.failure)
              this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'error')
              this.stats.recordUpstreamError({
                kind: 'other',
                ...errStatus === undefined ? {} : { status: errStatus },
                code: chunk.reason.failure.code,
                message: chunk.reason.failure.message,
                provider: candidate.provider,
                model: candidate.model,
                now: timestamp,
              })
            } else {
              this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'aborted')
            }
            this.stats.recordFailoverSwitchOutcome(false)
            this.pool.recordSwitch({
              timestamp,
              fromProvider: override.fromProvider,
              fromModel: override.fromModel,
              toProvider: candidate.provider,
              toModel: candidate.model,
              ...switchStatus === undefined ? {} : { status: switchStatus },
              code: override.failure.code,
              message: override.failure.message,
              succeeded: false,
              trigger: 'failover',
            })
          } else {
            this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'success')
            this.stats.recordFailoverSwitchOutcome(true)
            this.pool.recordSuccess(candidate.key, timestamp)
            this.pool.recordSwitch({
              timestamp,
              fromProvider: override.fromProvider,
              fromModel: override.fromModel,
              toProvider: candidate.provider,
              toModel: candidate.model,
              ...switchStatus === undefined ? {} : { status: switchStatus },
              code: override.failure.code,
              message: override.failure.message,
              succeeded: true,
              trigger: 'failover',
            })
          }
          this.emitStatusUpdated()
          yield sanitizeSwitchedFinish(chunk, switchedRoute)
          return
        }
        yield chunk
      }
    } finally {
      if (!completed) {
        this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'aborted')
        this.stats.recordFailoverSwitchOutcome(false)
        const close = iterator.return?.bind(iterator)
        if (close !== undefined) await close()
      }
    }
  }

  private consumePendingMidStreamRefusal(options: GenerateOptions): PendingRefusalOverride | undefined {
    const sessionKey = options.sessionId === undefined ? '' : String(options.sessionId)
    if (options.signal !== undefined) {
      const bySignal = this.pendingMidStreamRefusal.get(options.signal)
      if (bySignal !== undefined) {
        this.pendingMidStreamRefusal.delete(options.signal)
        if (sessionKey.length > 0) this.pendingMidStreamRefusalBySession.delete(sessionKey)
        return bySignal
      }
    }
    if (sessionKey.length > 0) {
      const bySession = this.pendingMidStreamRefusalBySession.get(sessionKey)
      if (bySession !== undefined) {
        this.pendingMidStreamRefusalBySession.delete(sessionKey)
        if (this.now() <= bySession.expiresAt) {
          return bySession.override
        }
      }
    }
    return undefined
  }

  private handleStream(
    options: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    if (this.internalDispatches.has(options)) {
      return next()
    }
    const settings = snapshotConfig(this.config)
    if (!settings.enabled || options.signal?.aborted === true) {
      return next()
    }
    const refusalOverride = this.consumePendingMidStreamRefusal(options)
    if (refusalOverride !== undefined) {
      return this.executeRefusalOverride(options, refusalOverride)
    }
    const contextOverride = this.consumePendingContextFallback(options)
    if (contextOverride !== undefined) {
      return this.executeContextOverride(options, contextOverride)
    }
    if (options.signal !== undefined) {
      this.lastStreamRouteBySignal.set(options.signal, {
        provider: options.provider,
        model: options.model,
        ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
      })
    }
    const candidates = this.pool.buildAttemptPlan(options, settings, this.now())
    if (candidates.length === 0) {
      if (!hasRefusalFallback(settings)) {
        return this.observePassthroughStream(options, next, settings)
      }
      const originalCandidate: AttemptCandidate = {
        key: targetKeyOf(options.provider, options.model, options.reasoningEffort),
        provider: options.provider,
        model: options.model,
        ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
        useNext: true,
      }
      return this.executeWithFailover(options, next, [originalCandidate], settings, 0)
    }
    const poolSize = settings.strategy === 'round-robin' ? candidates.length : activePoolOf(settings).length
    return this.executeWithFailover(options, next, candidates, settings, poolSize)
  }

  private async * observePassthroughStream(
    options: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
    settings: FailoverSettings,
  ): AsyncGenerator<StreamChunk> {
    this.stats.recordRequest(false)
    this.stats.recordModelCallStart(options.provider, options.model, 'primary', this.now())
    const stream = next()
    const iterator = stream[Symbol.asyncIterator]()
    let completed = false
    try {
      while (true) {
        const item = await iterator.next()
        if (item.done) {
          completed = true
          break
        }
        const chunk = item.value
        if (chunk.type === 'finish') {
          completed = true
          const timestamp = this.now()
          const { reason } = chunk
          if (reason.kind === 'error') {
            const refused = isContentRefusal(reason.failure, settings, options.signal)
            const status = extractHttpStatus(reason.failure)
            this.stats.recordModelCallOutcome(options.provider, options.model, refused ? 'refusal' : 'error')
            this.stats.recordUpstreamError({
              kind: refused ? 'refusal' : 'other',
              ...status === undefined ? {} : { status },
              code: reason.failure.code,
              message: reason.failure.message,
              provider: options.provider,
              model: options.model,
              now: timestamp,
            })
          } else if (reason.kind === 'aborted') {
            this.stats.recordModelCallOutcome(options.provider, options.model, 'aborted')
          } else {
            this.stats.recordModelCallOutcome(options.provider, options.model, 'success')
          }
          this.emitStatusUpdated()
          yield chunk
          return
        }
        yield chunk
      }
    } finally {
      if (!completed) {
        this.stats.recordModelCallOutcome(options.provider, options.model, 'aborted')
        const close = iterator.return?.bind(iterator)
        if (close !== undefined) await close()
      }
    }
  }

  private async * executeRefusalOverride(
    options: GenerateOptions,
    override: PendingRefusalOverride,
  ): AsyncGenerator<StreamChunk> {
    const candidate = buildRefusalCandidate(override.fallback)
    if (options.signal !== undefined) {
      this.lastStreamRouteBySignal.set(options.signal, {
        provider: candidate.provider,
        model: candidate.model,
        ...candidate.reasoningEffort === undefined ? {} : { reasoningEffort: candidate.reasoningEffort },
      })
    }
    this.stats.recordModelCallStart(candidate.provider, candidate.model, 'refusal-fallback', this.now())
    const rewritten = rewriteRequestOptions(options, candidate)
    this.internalDispatches.add(rewritten)
    const stream = this.ctx.llm.stream(rewritten)
    const iterator = stream[Symbol.asyncIterator]()
    const switchedRoute = candidate.provider !== options.provider || candidate.model !== options.model
    let completed = false
    try {
      while (true) {
        const item = await iterator.next()
        if (item.done) {
          completed = true
          break
        }
        const chunk = item.value
        if (chunk.type === 'finish') {
          completed = true
          const timestamp = this.now()
          const switchStatus = extractHttpStatus(override.failure)
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            if (chunk.reason.kind === 'error') {
              const fallbackStatus = extractHttpStatus(chunk.reason.failure)
              this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'error')
              this.stats.recordUpstreamError({
                kind: 'other',
                ...fallbackStatus === undefined ? {} : { status: fallbackStatus },
                code: chunk.reason.failure.code,
                message: chunk.reason.failure.message,
                provider: candidate.provider,
                model: candidate.model,
                now: timestamp,
              })
            } else {
              this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'aborted')
            }
            this.stats.recordRefusalFallbackOutcome(false)
            this.pool.recordSwitch({
              timestamp,
              fromProvider: override.fromProvider,
              fromModel: override.fromModel,
              toProvider: candidate.provider,
              toModel: candidate.model,
              ...switchStatus === undefined ? {} : { status: switchStatus },
              code: override.failure.code,
              message: override.failure.message,
              succeeded: false,
              trigger: 'refusal',
            })
          } else {
            this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'success')
            this.stats.recordRefusalFallbackOutcome(true)
            this.pool.recordSuccess(candidate.key, timestamp)
            if (override.rewindRoundRobin !== undefined && override.rewindRoundRobin > 0) {
              this.pool.rewindCursor(override.rewindRoundRobin)
            }
            this.pool.recordSwitch({
              timestamp,
              fromProvider: override.fromProvider,
              fromModel: override.fromModel,
              toProvider: candidate.provider,
              toModel: candidate.model,
              ...switchStatus === undefined ? {} : { status: switchStatus },
              code: override.failure.code,
              message: override.failure.message,
              succeeded: true,
              trigger: 'refusal',
            })
          }
          this.emitStatusUpdated()
          yield sanitizeSwitchedFinish(chunk, switchedRoute)
          return
        }
        yield chunk
      }
    } finally {
      if (!completed) {
        this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'aborted')
        this.stats.recordRefusalFallbackOutcome(false)
        const close = iterator.return?.bind(iterator)
        if (close !== undefined) await close()
      }
    }
  }

  private async * executeWithFailover(
    options: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
    candidates: readonly AttemptCandidate[],
    settings: FailoverSettings,
    poolSize: number,
  ): AsyncGenerator<StreamChunk> {
    const firstCandidate = candidates[0]
    const roundRobinRotated = settings.strategy === 'round-robin'
      && firstCandidate !== undefined
      && (firstCandidate.provider !== options.provider || firstCandidate.model !== options.model)
    this.stats.recordRequest(roundRobinRotated)

    let pendingSwitchFrom: {
      readonly provider: string
      readonly model: string
      readonly failure: LlmFailure
    } | undefined

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]
      if (candidate === undefined) continue
      const nextCandidate = candidates[index + 1]
      const hasNext = nextCandidate !== undefined
      const switchedRoute = candidate.provider !== options.provider || candidate.model !== options.model
      if (options.signal !== undefined) {
        const effort = candidate.useNext ? options.reasoningEffort : candidate.reasoningEffort
        this.lastStreamRouteBySignal.set(options.signal, {
          provider: candidate.provider,
          model: candidate.model,
          ...effort === undefined ? {} : { reasoningEffort: effort },
        })
      }
      this.stats.recordModelCallStart(
        candidate.provider,
        candidate.model,
        index === 0 ? 'primary' : 'failover',
        this.now(),
      )
      let iterator: AsyncIterator<StreamChunk> | undefined
      let emittedOutput = false
      let completed = false
      let retryNextCandidate = false
      const bufferedChunks: StreamChunk[] = []
      let terminalFailure: { readonly failure: LlmFailure; readonly chunk?: StreamChunk; readonly thrown?: unknown } | undefined

      try {
        let stream: AsyncIterable<StreamChunk>
        if (candidate.useNext) {
          stream = next()
        } else {
          const rewritten = rewriteRequestOptions(options, candidate)
          this.internalDispatches.add(rewritten)
          stream = this.ctx.llm.stream(rewritten)
        }
        iterator = stream[Symbol.asyncIterator]()

        while (true) {
          const item = await iterator.next()
          if (item.done) {
            completed = true
            for (const buffered of bufferedChunks) yield buffered
            bufferedChunks.length = 0
            break
          }
          const chunk = item.value
          if (chunk.type === 'finish') {
            completed = true
            const { reason } = chunk
            if (reason.kind === 'error' || reason.kind === 'aborted') {
              if (reason.kind === 'error') {
                terminalFailure = { failure: reason.failure, chunk }
                break
              }
              this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'aborted')
              if (pendingSwitchFrom !== undefined) {
                this.stats.recordFailoverSwitchOutcome(false)
              }
              this.emitStatusUpdated()
              for (const buffered of bufferedChunks) yield buffered
              bufferedChunks.length = 0
              yield sanitizeSwitchedFinish(chunk, switchedRoute)
              return
            }

            const timestamp = this.now()
            this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'success')
            this.pool.recordSuccess(candidate.key, timestamp)
            if (pendingSwitchFrom !== undefined) {
              this.stats.recordFailoverSwitchOutcome(true)
              const switchStatus = extractHttpStatus(pendingSwitchFrom.failure)
              this.pool.recordSwitch({
                timestamp,
                fromProvider: pendingSwitchFrom.provider,
                fromModel: pendingSwitchFrom.model,
                toProvider: candidate.provider,
                toModel: candidate.model,
                ...switchStatus === undefined ? {} : { status: switchStatus },
                code: pendingSwitchFrom.failure.code,
                message: pendingSwitchFrom.failure.message,
                succeeded: true,
                trigger: 'failover',
              })
            }
            this.emitStatusUpdated()
            for (const buffered of bufferedChunks) yield buffered
            bufferedChunks.length = 0
            yield sanitizeSwitchedFinish(chunk, switchedRoute)
            return
          }

          if (!emittedOutput) {
            if (!hasVisibleOutput(chunk)) {
              bufferedChunks.push(chunk)
              continue
            }
            emittedOutput = true
            for (const buffered of bufferedChunks) yield buffered
            bufferedChunks.length = 0
          }
          yield chunk
        }
      } catch (error: unknown) {
        completed = true
        if (options.signal?.aborted === true) {
          this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'aborted')
          if (pendingSwitchFrom !== undefined) {
            this.stats.recordFailoverSwitchOutcome(false)
          }
          throw error
        }
        terminalFailure = { failure: normalizeThrownFailure(error), thrown: error }
      } finally {
        if (!completed) {
          this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'aborted')
          if (pendingSwitchFrom !== undefined) {
            this.stats.recordFailoverSwitchOutcome(false)
          }
          const close = iterator?.return?.bind(iterator)
          if (close !== undefined) await close()
        }
      }

      if (terminalFailure !== undefined) {
        const { failure, chunk, thrown } = terminalFailure
        const matchedRefusal = hasRefusalFallback(settings)
          && isContentRefusal(failure, settings, options.signal)
          && !isSameRoute(candidate, settings.refusalFallback)
        if (matchedRefusal) {
          const timestamp = this.now()
          const status = extractHttpStatus(failure)
          this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'refusal')
          this.stats.recordUpstreamError({
            kind: 'refusal',
            ...status === undefined ? {} : { status },
            code: failure.code,
            message: failure.message,
            provider: candidate.provider,
            model: candidate.model,
            now: timestamp,
          })
          if (pendingSwitchFrom !== undefined) {
            this.stats.recordFailoverSwitchOutcome(false)
          }
          if (!emittedOutput) {
            bufferedChunks.length = 0
            this.ctx.logger.warn(
              'llm-failover: %s/%s refused (%s); invoking one-shot fallback %s/%s',
              candidate.provider,
              candidate.model,
              failure.code,
              settings.refusalFallback.provider,
              settings.refusalFallback.model,
            )
            const rewindRoundRobin = settings.strategy === 'round-robin' && index === 0 ? poolSize : 0
            yield* this.executeRefusalOverride(options, {
              fromProvider: candidate.provider,
              fromModel: candidate.model,
              failure,
              fallback: settings.refusalFallback,
              ...rewindRoundRobin > 0 ? { rewindRoundRobin } : {},
            })
            return
          }
          this.emitStatusUpdated()
          if (chunk !== undefined) {
            yield sanitizeSwitchedFinish(chunk, switchedRoute)
            return
          }
          throw thrown
        }

        const failed = shouldFailover(failure, settings, options.signal)
          || (isContextWindowExceeded(failure, options.signal) && hasNext)
        const timestamp = this.now()
        const status = extractHttpStatus(failure)
        this.stats.recordModelCallOutcome(candidate.provider, candidate.model, 'error')
        this.stats.recordUpstreamError({
          kind: failed ? 'failover' : 'other',
          ...status === undefined ? {} : { status },
          code: failure.code,
          message: failure.message,
          provider: candidate.provider,
          model: candidate.model,
          now: timestamp,
        })
        if (pendingSwitchFrom !== undefined) {
          this.stats.recordFailoverSwitchOutcome(false)
        }
        if (failed) {
          this.pool.recordFailure(candidate.key, failure, settings, timestamp)
          if (pendingSwitchFrom !== undefined) {
            const switchStatus = extractHttpStatus(pendingSwitchFrom.failure)
            this.pool.recordSwitch({
              timestamp,
              fromProvider: pendingSwitchFrom.provider,
              fromModel: pendingSwitchFrom.model,
              toProvider: candidate.provider,
              toModel: candidate.model,
              ...switchStatus === undefined ? {} : { status: switchStatus },
              code: pendingSwitchFrom.failure.code,
              message: pendingSwitchFrom.failure.message,
              succeeded: false,
              trigger: 'failover',
            })
          }
          this.emitStatusUpdated()
          if (!emittedOutput && hasNext) {
            bufferedChunks.length = 0
            this.ctx.logger.warn(
              'llm-failover: %s/%s failed (%s status=%s); switching to %s/%s',
              candidate.provider,
              candidate.model,
              failure.code,
              String(extractHttpStatus(failure) ?? 'n/a'),
              nextCandidate.provider,
              nextCandidate.model,
            )
            pendingSwitchFrom = {
              provider: candidate.provider,
              model: candidate.model,
              failure,
            }
            retryNextCandidate = true
          }
        } else {
          this.emitStatusUpdated()
        }

        if (!retryNextCandidate) {
          for (const buffered of bufferedChunks) yield buffered
          bufferedChunks.length = 0
          if (chunk !== undefined) {
            yield sanitizeSwitchedFinish(chunk, switchedRoute)
            return
          }
          throw thrown
        }
      }

      if (!retryNextCandidate) return
    }
  }

  /**
   * Read the live failover runtime status, target health, recent switches, and
   * cached upstream model lists.
   * @returns detached runtime status snapshot.
   */
  @Remote
  getStatus(): FailoverRuntimeStatus {
    const settings = snapshotConfig(this.config)
    const now = this.now()
    return {
      enabled: settings.enabled,
      strategy: settings.strategy,
      maxTargets: settings.maxTargets,
      activeCursor: this.pool.activeCursor,
      refusalFallback: settings.refusalFallback,
      refusalFallbackCount: this.stats.successfulRefusalFallbacks,
      stats: this.stats.snapshot(),
      targets: this.pool.snapshotTargets(settings, now),
      recentEvents: this.pool.snapshotEvents(),
      upstreamCache: this.puller.getCache(),
    }
  }

  /**
   * Pull upstream models for one provider route and update the shared cache.
   * @param provider - registered or configured provider route id.
   * @param force - bypass cached upstream results when `true`.
   * @returns updated provider model snapshot.
   */
  @Remote
  pullUpstreamModels(provider: string, force?: boolean): Promise<ProviderUpstreamModelsSnapshot> {
    return this.puller.pullProvider(provider, { force: force ?? true })
  }

  /**
   * Pull upstream models for every registered provider and every provider
   * referenced by configured failover targets or the refusal fallback target.
   * @returns updated snapshot map keyed by provider id.
   */
  @Remote
  pullAllUpstreamModels(): Promise<Record<string, ProviderUpstreamModelsSnapshot>> {
    const settings = snapshotConfig(this.config)
    const providers = new Set<string>(this.ctx.llm.listProviders().map(info => info.id))
    for (const target of settings.targets) {
      if (target.provider.length > 0) providers.add(target.provider)
    }
    if (settings.refusalFallback.provider.length > 0) {
      providers.add(settings.refusalFallback.provider)
    }
    return this.puller.pullAll({ providers: [...providers], force: true })
  }

  /**
   * Reset health and cooldown state for one target slot id, or all routes when omitted.
   * @param targetId - optional configured slot id.
   * @returns updated runtime status snapshot.
   */
  @Remote
  resetHealth(targetId?: string): FailoverRuntimeStatus {
    const settings = snapshotConfig(this.config)
    this.pool.resetHealth(settings.targets, targetId)
    this.emitStatusUpdated()
    return this.getStatus()
  }

  /**
   * Clear cumulative failover statistics, model call breakdowns, error-reason
   * buckets, and recent transition logs without clearing active cooldowns.
   * @returns updated runtime status snapshot.
   */
  @Remote
  resetStats(): FailoverRuntimeStatus {
    this.stats.reset(this.now())
    this.pool.clearEvents()
    this.emitStatusUpdated()
    return this.getStatus()
  }

  /**
   * Append a pulled upstream model to a provider's explicit `models` list in
   * settings when one exists and does not already include `model.id`. This lets
   * adapters such as `llm-pi-ai` route to newly discovered upstream models
   * without manual duplication in Settings -> Models.
   * @param provider - configurable provider route id.
   * @param model - pulled upstream model metadata to adopt.
   * @returns whether the provider settings list was modified.
   */
  @Remote
  async adoptUpstreamModel(
    provider: string,
    model: PulledUpstreamModel,
  ): Promise<AdoptUpstreamModelResult> {
    const modelId = model.id.trim()
    if (provider.trim().length === 0 || modelId.length === 0) return { adopted: false }
    const settingsService = this.ctx.get('settings')
    if (settingsService === undefined || !settingsService.writable) return { adopted: false }
    const entry = this.ctx.llm.listConfigurableProviders().find(item => item.provider === provider)
    if (entry === undefined) return { adopted: false }
    const descriptor = settingsService.describe({ redactSecrets: true }).find(item => item.ns === entry.settingsNs)
    if (descriptor === undefined) return { adopted: false }

    let profile: unknown = descriptor.value
    for (const segment of entry.settingsPath) {
      if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return { adopted: false }
      profile = Reflect.get(profile, segment)
    }
    if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return { adopted: false }
    const existingModels: unknown = Reflect.get(profile, 'models')
    if (!Array.isArray(existingModels)) return { adopted: false }

    const alreadyPresent = existingModels.some(item =>
      typeof item === 'object' && item !== null && Reflect.get(item, 'id') === modelId)
    if (alreadyPresent) return { adopted: false }

    const added: Record<string, unknown> = {
      id: modelId,
      name: model.name.trim().length > 0 ? model.name.trim() : modelId,
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
    }
    const existingList: readonly unknown[] = existingModels
    await settingsService.mutate(
      entry.settingsNs,
      [{ op: 'set', path: [...entry.settingsPath, 'models'], value: [...existingList, added] }],
      descriptor.revision,
    )
    return { adopted: true }
  }
}

/** Plugin name used by Cordis Loader metadata. */
export const name = 'llm-failover'
/** Required Cordis services for {@link LlmFailoverService}. */
export const inject = ['llm']

export default LlmFailoverService
