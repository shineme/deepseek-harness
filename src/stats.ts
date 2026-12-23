/**
 * Bounded in-memory statistics collector for failover switches, round-robin
 * rotations, per-model invocations, upstream error reasons, and content
 * refusal fallback executions.
 *
 * @module @deepseek-ai/dsh-llm-failover/stats
 */

import type {
  FailoverStatistics,
  ModelCallStats,
  UpstreamErrorKind,
  UpstreamErrorReasonStats,
} from './types.ts'

/** Maximum number of distinct `(provider, model)` entries retained in memory. */
export const MAX_MODEL_CALL_STATS = 100

/** Maximum number of distinct upstream error-reason buckets retained in memory. */
export const MAX_ERROR_REASON_STATS = 50

/** Maximum character length kept for normalized error sample messages. */
export const MAX_ERROR_SAMPLE_LENGTH = 160

/** Mutable per-model invocation bucket. */
interface MutableModelStats {
  readonly provider: string
  readonly model: string
  totalCalls: number
  successCalls: number
  errorCalls: number
  refusalCalls: number
  abortedCalls: number
  failoverInCount: number
  refusalFallbackInCount: number
  lastCalledAt: number | null
}

/** Mutable error-reason bucket. */
interface MutableErrorReason {
  readonly key: string
  readonly kind: UpstreamErrorKind
  readonly status?: number
  readonly code: string
  sampleMessage: string
  count: number
  lastSeenAt: number
  lastRoute: string
}

/** Call role passed when recording the start of one upstream stream attempt. */
export type ModelCallRole = 'primary' | 'failover' | 'refusal-fallback'

/** Settled outcome passed when recording the end of one upstream stream attempt. */
export type ModelCallOutcome = 'success' | 'error' | 'refusal' | 'aborted'

function modelKeyOf(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

function normalizeSampleMessage(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= MAX_ERROR_SAMPLE_LENGTH) return collapsed
  return `${collapsed.slice(0, MAX_ERROR_SAMPLE_LENGTH - 1)}…`
}

function evictOldest<T>(map: Map<string, T>, timestampOf: (value: T) => number): void {
  let oldestKey: string | undefined
  let oldestTime = Number.POSITIVE_INFINITY
  for (const [key, value] of map) {
    const time = timestampOf(value)
    if (time < oldestTime) {
      oldestTime = time
      oldestKey = key
    }
  }
  if (oldestKey !== undefined) map.delete(oldestKey)
}

/**
 * Stateful in-memory statistics tracker exposed via `FailoverRuntimeStatus.stats`.
 */
export class FailoverStatsTracker {
  private startedAt: number
  private totalRequests = 0
  private totalModelCalls = 0
  private totalSuccessCalls = 0
  private totalUpstreamErrors = 0
  private totalFailoverSwitches = 0
  private successfulFailoverSwitches = 0
  private failedFailoverSwitches = 0
  private totalRoundRobinRotations = 0
  private totalRefusalFallbacks = 0
  private successfulRefusalFallbackCount = 0
  private failedRefusalFallbacks = 0
  private readonly models = new Map<string, MutableModelStats>()
  private readonly reasons = new Map<string, MutableErrorReason>()

  /**
   * @param startedAt - epoch milliseconds when collection starts.
   */
  constructor(startedAt: number) {
    this.startedAt = startedAt
  }

  /** Total successful one-shot refusal fallback invocations since start or reset. */
  get successfulRefusalFallbacks(): number {
    return this.successfulRefusalFallbackCount
  }

  private getOrCreateModel(provider: string, model: string, now: number | null): MutableModelStats {
    const key = modelKeyOf(provider, model)
    let entry = this.models.get(key)
    if (entry === undefined) {
      if (this.models.size >= MAX_MODEL_CALL_STATS) {
        evictOldest(this.models, item => item.lastCalledAt ?? 0)
      }
      entry = {
        provider,
        model,
        totalCalls: 0,
        successCalls: 0,
        errorCalls: 0,
        refusalCalls: 0,
        abortedCalls: 0,
        failoverInCount: 0,
        refusalFallbackInCount: 0,
        lastCalledAt: now,
      }
      this.models.set(key, entry)
    } else if (now !== null) {
      entry.lastCalledAt = now
    }
    return entry
  }

  /**
   * Record one logical streaming request entering the middleware.
   * @param roundRobinRotated - whether round-robin selected a route other than the original request route.
   */
  recordRequest(roundRobinRotated: boolean): void {
    this.totalRequests += 1
    if (roundRobinRotated) this.totalRoundRobinRotations += 1
  }

  /**
   * Record the start of one upstream model stream invocation.
   * @param provider - provider route id.
   * @param model - model id on that provider.
   * @param kind - whether the attempt is a primary request, failover switch, or refusal fallback.
   * @param now - current epoch milliseconds.
   */
  recordModelCallStart(provider: string, model: string, kind: ModelCallRole, now: number): void {
    const entry = this.getOrCreateModel(provider, model, now)
    entry.totalCalls += 1
    this.totalModelCalls += 1
    if (kind === 'failover') {
      entry.failoverInCount += 1
      this.totalFailoverSwitches += 1
    } else if (kind === 'refusal-fallback') {
      entry.refusalFallbackInCount += 1
      this.totalRefusalFallbacks += 1
    }
  }

  /**
   * Record the final outcome for one upstream model stream invocation.
   * @param provider - provider route id.
   * @param model - model id on that provider.
   * @param outcome - settled stream outcome.
   */
  recordModelCallOutcome(provider: string, model: string, outcome: ModelCallOutcome): void {
    const entry = this.getOrCreateModel(provider, model, null)
    if (outcome === 'success') {
      entry.successCalls += 1
      this.totalSuccessCalls += 1
    } else if (outcome === 'error') {
      entry.errorCalls += 1
      this.totalUpstreamErrors += 1
    } else if (outcome === 'refusal') {
      entry.refusalCalls += 1
      this.totalUpstreamErrors += 1
    } else {
      entry.abortedCalls += 1
    }
  }

  /**
   * Record one upstream error or content refusal in the grouped reason table.
   * @param params - classification, HTTP status, code, diagnostic message, route, and timestamp.
   */
  recordUpstreamError(params: {
    readonly kind: UpstreamErrorKind
    readonly status?: number
    readonly code: string
    readonly message: string
    readonly provider: string
    readonly model: string
    readonly now: number
  }): void {
    const statusToken = params.status === undefined ? 'none' : String(params.status)
    const key = `${params.kind}:${statusToken}:${params.code}`
    const sampleMessage = normalizeSampleMessage(params.message)
    const lastRoute = `${params.provider}/${params.model}`
    let bucket = this.reasons.get(key)
    if (bucket === undefined) {
      if (this.reasons.size >= MAX_ERROR_REASON_STATS) {
        evictOldest(this.reasons, item => item.lastSeenAt)
      }
      bucket = {
        key,
        kind: params.kind,
        ...params.status === undefined ? {} : { status: params.status },
        code: params.code,
        sampleMessage,
        count: 0,
        lastSeenAt: params.now,
        lastRoute,
      }
      this.reasons.set(key, bucket)
    } else {
      bucket.lastSeenAt = params.now
      bucket.lastRoute = lastRoute
      if (sampleMessage.length > 0) bucket.sampleMessage = sampleMessage
    }
    bucket.count += 1
  }

  /**
   * Record whether a failover-switched attempt succeeded.
   * @param succeeded - `true` when the failover target finished without error or abort.
   */
  recordFailoverSwitchOutcome(succeeded: boolean): void {
    if (succeeded) this.successfulFailoverSwitches += 1
    else this.failedFailoverSwitches += 1
  }

  /**
   * Record whether a one-shot refusal fallback attempt succeeded.
   * @param succeeded - `true` when the fallback model finished without error or abort.
   */
  recordRefusalFallbackOutcome(succeeded: boolean): void {
    if (succeeded) this.successfulRefusalFallbackCount += 1
    else this.failedRefusalFallbacks += 1
  }

  /**
   * Clear all counters, model breakdowns, and error-reason buckets.
   * @param now - epoch milliseconds recorded as the new `startedAt`.
   */
  reset(now: number): void {
    this.startedAt = now
    this.totalRequests = 0
    this.totalModelCalls = 0
    this.totalSuccessCalls = 0
    this.totalUpstreamErrors = 0
    this.totalFailoverSwitches = 0
    this.successfulFailoverSwitches = 0
    this.failedFailoverSwitches = 0
    this.totalRoundRobinRotations = 0
    this.totalRefusalFallbacks = 0
    this.successfulRefusalFallbackCount = 0
    this.failedRefusalFallbacks = 0
    this.models.clear()
    this.reasons.clear()
  }

  /**
   * Produce a detached, sorted statistics snapshot suitable for Remote transport.
   * @returns snapshot of all counters, model call rows, and error-reason buckets.
   */
  snapshot(): FailoverStatistics {
    const modelCalls: ModelCallStats[] = [...this.models.values()]
      .map(entry => ({ ...entry }))
      .sort((a, b) => {
        if (b.totalCalls !== a.totalCalls) return b.totalCalls - a.totalCalls
        return (b.lastCalledAt ?? 0) - (a.lastCalledAt ?? 0)
      })
    const errorReasons: UpstreamErrorReasonStats[] = [...this.reasons.values()]
      .map(bucket => ({ ...bucket }))
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count
        return b.lastSeenAt - a.lastSeenAt
      })
    return {
      startedAt: this.startedAt,
      totalRequests: this.totalRequests,
      totalModelCalls: this.totalModelCalls,
      totalSuccessCalls: this.totalSuccessCalls,
      totalUpstreamErrors: this.totalUpstreamErrors,
      totalFailoverSwitches: this.totalFailoverSwitches,
      successfulFailoverSwitches: this.successfulFailoverSwitches,
      failedFailoverSwitches: this.failedFailoverSwitches,
      totalRoundRobinRotations: this.totalRoundRobinRotations,
      totalRefusalFallbacks: this.totalRefusalFallbacks,
      successfulRefusalFallbacks: this.successfulRefusalFallbackCount,
      failedRefusalFallbacks: this.failedRefusalFallbacks,
      modelCalls,
      errorReasons,
    }
  }
}
