/**
 * Runtime target health tracker, cooldown manager, round-robin scheduler, and
 * bounded switch-event log for `@deepseek-ai/dsh-llm-failover`.
 *
 * @module @deepseek-ai/dsh-llm-failover/pool
 */
import type { GenerateOptions, LlmFailure } from '@deepseek-ai/dsh-llm';
import type { FailoverSettings, FailoverSwitchEvent, FailoverTarget, FailoverTargetHealth } from './types.ts';
/** Maximum number of failover switch events retained in memory. */
export declare const MAX_RECENT_EVENTS = 50;
/** One planned dispatch candidate derived from the active pool and request options. */
export interface AttemptCandidate {
    /** Exact route key used to track health and cooldown. */
    readonly key: string;
    /** Provider route to call. */
    readonly provider: string;
    /** Model id to call. */
    readonly model: string;
    /** Optional reasoning effort override declared by the configured target slot. */
    readonly reasoningEffort?: string;
    /** Configured slot id when sourced from the polling pool, otherwise `undefined`. */
    readonly targetId?: string;
    /**
     * True when this candidate matches the incoming request exactly and should
     * be dispatched via the `llm/stream` waterfall's `next()` callback.
     */
    readonly useNext: boolean;
}
/**
 * Build the stable health-tracking key for one exact provider/model/effort route.
 * @param provider - provider route id.
 * @param model - model id.
 * @param reasoningEffort - optional reasoning effort override.
 * @returns deterministic composite key.
 */
export declare function targetKeyOf(provider: string, model: string, reasoningEffort?: string): string;
/**
 * Compute the cooldown duration applied after one failing attempt.
 * Honors a positive `providerRetryAfterMs` when larger than the configured cooldown,
 * capped at {@link MAX_COOLDOWN_MS}.
 * @param configuredMs - configured cooldown duration in milliseconds.
 * @param failure - failure facts reported by the upstream route.
 * @returns effective cooldown duration in milliseconds.
 */
export declare function effectiveCooldownMs(configuredMs: number, failure: LlmFailure): number;
/**
 * Return the enabled, non-empty targets admitted to the active pool under `maxTargets`.
 * @param settings - current failover settings snapshot.
 * @returns ordered active target slots.
 */
export declare function activePoolOf(settings: FailoverSettings): FailoverTarget[];
/**
 * Stateful pool coordinator tracking route cooldowns, round-robin cursor, and
 * recent failover switch events.
 */
export declare class FailoverPool {
    private readonly records;
    private readonly recent;
    private cursor;
    /** Current round-robin cursor index. */
    get activeCursor(): number;
    /**
     * Step the round-robin cursor back by one slot so the next request returns to
     * the target that triggered a one-shot refusal substitution.
     * @param poolSize - current size of the active polling pool.
     */
    rewindCursor(poolSize: number): void;
    /**
     * Check whether a route key is currently inside its cooldown window.
     * @param key - composite key from {@link targetKeyOf}.
     * @param now - current epoch milliseconds.
     * @returns `true` while `now < cooldownUntil`.
     */
    isCoolingDown(key: string, now: number): boolean;
    private getOrCreate;
    private canUseNext;
    /**
     * Build the ordered list of candidates to attempt for one streaming request.
     * Deduplicates candidates by exact `(provider, model, reasoningEffort)`.
     * @param options - incoming streaming request options.
     * @param settings - current failover settings snapshot.
     * @param now - current epoch milliseconds.
     * @returns ordered attempt plan.
     */
    buildAttemptPlan(options: GenerateOptions, settings: FailoverSettings, now: number): AttemptCandidate[];
    /**
     * Record one matching upstream failure and place the route in cooldown.
     * @param key - composite route key from {@link targetKeyOf}.
     * @param failure - failure facts from the attempted stream.
     * @param settings - current failover settings snapshot.
     * @param now - current epoch milliseconds.
     */
    recordFailure(key: string, failure: LlmFailure, settings: FailoverSettings, now: number): void;
    /**
     * Record one successful completion, clearing consecutive failures and cooldown.
     * @param key - composite route key from {@link targetKeyOf}.
     * @param now - current epoch milliseconds.
     */
    recordSuccess(key: string, now: number): void;
    /**
     * Append one switch transition to the bounded recent-event buffer (newest first).
     * @param event - completed transition record.
     */
    recordSwitch(event: FailoverSwitchEvent): void;
    /**
     * Clear recent transition events without modifying route cooldowns or cursor.
     */
    clearEvents(): void;
    /**
     * Clear cooldown and error counters for one target slot id, or all routes when omitted.
     * @param targets - configured target list used to resolve a target id to route keys.
     * @param targetId - optional slot id to reset; omission resets every route and cursor.
     */
    resetHealth(targets: readonly FailoverTarget[], targetId?: string): void;
    /**
     * Produce detached health snapshots for all configured target slots.
     * @param settings - current failover settings snapshot.
     * @param now - current epoch milliseconds.
     * @returns health snapshots preserving configured slot order.
     */
    snapshotTargets(settings: FailoverSettings, now: number): FailoverTargetHealth[];
    /**
     * Return a detached snapshot of recent failover transitions (newest first).
     * @returns copied event list.
     */
    snapshotEvents(): FailoverSwitchEvent[];
}
//# sourceMappingURL=pool.d.ts.map