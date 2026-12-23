/**
 * Runtime target health tracker, cooldown manager, round-robin scheduler, and
 * bounded switch-event log for `@deepseek-ai/dsh-llm-failover`.
 *
 * @module @deepseek-ai/dsh-llm-failover/pool
 */

import type { GenerateOptions, LlmFailure } from '@deepseek-ai/dsh-llm'
import { MAX_COOLDOWN_MS } from './config.ts'
import { extractHttpStatus } from './matcher.ts'
import type {
  FailoverSettings,
  FailoverSwitchEvent,
  FailoverTarget,
  FailoverTargetHealth,
} from './types.ts'

/** Maximum number of failover switch events retained in memory. */
export const MAX_RECENT_EVENTS = 50

/** Internal mutable health record tracked per exact `(provider, model, reasoningEffort)` route key. */
interface TargetHealthRecord {
  cooldownUntil: number | null
  consecutiveFailures: number
  successCount: number
  lastStatus?: number
  lastErrorCode?: string
  lastErrorMessage?: string
  lastErrorAt: number | null
  lastSuccessAt: number | null
}

/** One planned dispatch candidate derived from the active pool and request options. */
export interface AttemptCandidate {
  /** Exact route key used to track health and cooldown. */
  readonly key: string
  /** Provider route to call. */
  readonly provider: string
  /** Model id to call. */
  readonly model: string
  /** Optional reasoning effort override declared by the configured target slot. */
  readonly reasoningEffort?: string
  /** Configured slot id when sourced from the polling pool, otherwise `undefined`. */
  readonly targetId?: string
  /**
   * True when this candidate matches the incoming request exactly and should
   * be dispatched via the `llm/stream` waterfall's `next()` callback.
   */
  readonly useNext: boolean
}

/**
 * Build the stable health-tracking key for one exact provider/model/effort route.
 * @param provider - provider route id.
 * @param model - model id.
 * @param reasoningEffort - optional reasoning effort override.
 * @returns deterministic composite key.
 */
export function targetKeyOf(provider: string, model: string, reasoningEffort?: string): string {
  return JSON.stringify([provider, model, reasoningEffort ?? ''])
}

/**
 * Compute the cooldown duration applied after one failing attempt.
 * Honors a positive `providerRetryAfterMs` when larger than the configured cooldown,
 * capped at {@link MAX_COOLDOWN_MS}.
 * @param configuredMs - configured cooldown duration in milliseconds.
 * @param failure - failure facts reported by the upstream route.
 * @returns effective cooldown duration in milliseconds.
 */
export function effectiveCooldownMs(configuredMs: number, failure: LlmFailure): number {
  const retryAfter = failure.providerRetryAfterMs !== undefined
    && Number.isFinite(failure.providerRetryAfterMs)
    && failure.providerRetryAfterMs > 0
    ? Math.trunc(failure.providerRetryAfterMs)
    : 0
  if (configuredMs <= 0 && retryAfter <= 0) return 0
  return Math.min(Math.max(configuredMs, retryAfter), MAX_COOLDOWN_MS)
}

/**
 * Return the enabled, non-empty targets admitted to the active pool under `maxTargets`.
 * @param settings - current failover settings snapshot.
 * @returns ordered active target slots.
 */
export function activePoolOf(settings: FailoverSettings): FailoverTarget[] {
  return settings.targets
    .filter(target => target.enabled && target.provider.length > 0 && target.model.length > 0)
    .slice(0, settings.maxTargets)
}

/**
 * Stateful pool coordinator tracking route cooldowns, round-robin cursor, and
 * recent failover switch events.
 */
export class FailoverPool {
  private readonly records = new Map<string, TargetHealthRecord>()
  private readonly recent: FailoverSwitchEvent[] = []
  private cursor = 0

  /** Current round-robin cursor index. */
  get activeCursor(): number {
    return this.cursor
  }

  /**
   * Step the round-robin cursor back by one slot so the next request returns to
   * the target that triggered a one-shot refusal substitution.
   * @param poolSize - current size of the active polling pool.
   */
  rewindCursor(poolSize: number): void {
    if (poolSize <= 0) return
    this.cursor = (this.cursor - 1 + poolSize) % poolSize
  }

  /**
   * Check whether a route key is currently inside its cooldown window.
   * @param key - composite key from {@link targetKeyOf}.
   * @param now - current epoch milliseconds.
   * @returns `true` while `now < cooldownUntil`.
   */
  isCoolingDown(key: string, now: number): boolean {
    const until = this.records.get(key)?.cooldownUntil ?? null
    return until !== null && now < until
  }

  private getOrCreate(key: string): TargetHealthRecord {
    let record = this.records.get(key)
    if (record === undefined) {
      record = {
        cooldownUntil: null,
        consecutiveFailures: 0,
        successCount: 0,
        lastErrorAt: null,
        lastSuccessAt: null,
      }
      this.records.set(key, record)
    }
    return record
  }

  private canUseNext(options: GenerateOptions, provider: string, model: string, reasoningEffort?: string): boolean {
    if (options.provider !== provider || options.model !== model) return false
    if (reasoningEffort !== undefined && reasoningEffort !== options.reasoningEffort) return false
    return true
  }

  /**
   * Build the ordered list of candidates to attempt for one streaming request.
   * Deduplicates candidates by exact `(provider, model, reasoningEffort)`.
   * @param options - incoming streaming request options.
   * @param settings - current failover settings snapshot.
   * @param now - current epoch milliseconds.
   * @returns ordered attempt plan.
   */
  buildAttemptPlan(options: GenerateOptions, settings: FailoverSettings, now: number): AttemptCandidate[] {
    const pool = activePoolOf(settings)
    if (pool.length === 0) return []

    const poolCandidates: AttemptCandidate[] = []
    const seen = new Set<string>()
    for (const target of pool) {
      const key = targetKeyOf(target.provider, target.model, target.reasoningEffort)
      if (seen.has(key)) continue
      seen.add(key)
      poolCandidates.push({
        key,
        provider: target.provider,
        model: target.model,
        ...target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
        targetId: target.id,
        useNext: this.canUseNext(options, target.provider, target.model, target.reasoningEffort),
      })
    }

    if (settings.strategy === 'round-robin') {
      const start = this.cursor % poolCandidates.length
      this.cursor = (start + 1) % poolCandidates.length
      const rotated = [...poolCandidates.slice(start), ...poolCandidates.slice(0, start)]
      const healthy: AttemptCandidate[] = []
      const cooling: AttemptCandidate[] = []
      for (const candidate of rotated) {
        if (this.isCoolingDown(candidate.key, now)) cooling.push(candidate)
        else healthy.push(candidate)
      }
      return [...healthy, ...cooling]
    }

    // Failover mode: keep original request first unless it is explicitly in the
    // active pool, currently cooling down, and another healthy target exists.
    const originalKey = targetKeyOf(options.provider, options.model, options.reasoningEffort)
    const bareOriginalKey = targetKeyOf(options.provider, options.model)
    const originalTarget = poolCandidates.find(c =>
      c.key === originalKey || (c.key === bareOriginalKey && c.reasoningEffort === undefined))
    const originalCooldown = originalTarget !== undefined && this.isCoolingDown(originalTarget.key, now)

    const healthyPool = poolCandidates.filter(c => !this.isCoolingDown(c.key, now))
    const coolingPool = poolCandidates.filter(c => this.isCoolingDown(c.key, now))

    const ordered: AttemptCandidate[] = []
    const emitted = new Set<string>()
    const pushUnique = (candidate: AttemptCandidate): void => {
      if (emitted.has(candidate.key)) return
      emitted.add(candidate.key)
      ordered.push(candidate)
    }

    if (!originalCooldown || healthyPool.length === 0) {
      pushUnique({
        key: originalTarget?.key ?? originalKey,
        provider: options.provider,
        model: options.model,
        ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
        ...originalTarget?.targetId === undefined ? {} : { targetId: originalTarget.targetId },
        useNext: true,
      })
    }
    for (const candidate of healthyPool) pushUnique(candidate)
    for (const candidate of coolingPool) pushUnique(candidate)
    return ordered
  }

  /**
   * Record one matching upstream failure and place the route in cooldown.
   * @param key - composite route key from {@link targetKeyOf}.
   * @param failure - failure facts from the attempted stream.
   * @param settings - current failover settings snapshot.
   * @param now - current epoch milliseconds.
   */
  recordFailure(key: string, failure: LlmFailure, settings: FailoverSettings, now: number): void {
    const record = this.getOrCreate(key)
    const status = extractHttpStatus(failure)
    const cooldownDuration = effectiveCooldownMs(settings.cooldownMs, failure)
    record.consecutiveFailures += 1
    record.lastErrorAt = now
    record.lastErrorCode = failure.code
    record.lastErrorMessage = failure.message
    if (status !== undefined) record.lastStatus = status
    else delete record.lastStatus
    record.cooldownUntil = cooldownDuration > 0 ? now + cooldownDuration : null
  }

  /**
   * Record one successful completion, clearing consecutive failures and cooldown.
   * @param key - composite route key from {@link targetKeyOf}.
   * @param now - current epoch milliseconds.
   */
  recordSuccess(key: string, now: number): void {
    const record = this.getOrCreate(key)
    record.consecutiveFailures = 0
    record.successCount += 1
    record.cooldownUntil = null
    record.lastSuccessAt = now
  }

  /**
   * Append one switch transition to the bounded recent-event buffer (newest first).
   * @param event - completed transition record.
   */
  recordSwitch(event: FailoverSwitchEvent): void {
    this.recent.unshift(event)
    if (this.recent.length > MAX_RECENT_EVENTS) this.recent.length = MAX_RECENT_EVENTS
  }

  /**
   * Clear recent transition events without modifying route cooldowns or cursor.
   */
  clearEvents(): void {
    this.recent.length = 0
  }

  /**
   * Clear cooldown and error counters for one target slot id, or all routes when omitted.
   * @param targets - configured target list used to resolve a target id to route keys.
   * @param targetId - optional slot id to reset; omission resets every route and cursor.
   */
  resetHealth(targets: readonly FailoverTarget[], targetId?: string): void {
    if (targetId === undefined || targetId.length === 0) {
      this.records.clear()
      this.cursor = 0
      return
    }
    const target = targets.find(item => item.id === targetId)
    if (target === undefined) return
    const key = targetKeyOf(target.provider, target.model, target.reasoningEffort)
    this.records.delete(key)
    if (target.reasoningEffort === undefined) {
      // Also clear records stored with bare provider/model keys if any exist.
      this.records.delete(targetKeyOf(target.provider, target.model))
    }
  }

  /**
   * Produce detached health snapshots for all configured target slots.
   * @param settings - current failover settings snapshot.
   * @param now - current epoch milliseconds.
   * @returns health snapshots preserving configured slot order.
   */
  snapshotTargets(settings: FailoverSettings, now: number): FailoverTargetHealth[] {
    const activeIds = new Set(activePoolOf(settings).map(target => target.id))
    return settings.targets.map((target) => {
      const key = targetKeyOf(target.provider, target.model, target.reasoningEffort)
      const record = this.records.get(key)
      const cooldownUntil = record?.cooldownUntil !== null && record?.cooldownUntil !== undefined && now < record.cooldownUntil
        ? record.cooldownUntil
        : null
      return {
        id: target.id,
        provider: target.provider,
        model: target.model,
        ...target.label === undefined ? {} : { label: target.label },
        enabled: target.enabled,
        activeInPool: activeIds.has(target.id),
        healthy: cooldownUntil === null,
        cooldownUntil,
        consecutiveFailures: record?.consecutiveFailures ?? 0,
        successCount: record?.successCount ?? 0,
        ...record?.lastStatus === undefined ? {} : { lastStatus: record.lastStatus },
        ...record?.lastErrorCode === undefined ? {} : { lastErrorCode: record.lastErrorCode },
        ...record?.lastErrorMessage === undefined ? {} : { lastErrorMessage: record.lastErrorMessage },
        lastErrorAt: record?.lastErrorAt ?? null,
        lastSuccessAt: record?.lastSuccessAt ?? null,
      }
    })
  }

  /**
   * Return a detached snapshot of recent failover transitions (newest first).
   * @returns copied event list.
   */
  snapshotEvents(): FailoverSwitchEvent[] {
    return this.recent.map(event => ({ ...event }))
  }
}
