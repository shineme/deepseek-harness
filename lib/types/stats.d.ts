/**
 * Bounded in-memory statistics collector for failover switches, round-robin
 * rotations, per-model invocations, upstream error reasons, and content
 * refusal fallback executions.
 *
 * @module @deepseek-ai/dsh-llm-failover/stats
 */
import type { FailoverStatistics, UpstreamErrorKind } from './types.ts';
/** Maximum number of distinct `(provider, model)` entries retained in memory. */
export declare const MAX_MODEL_CALL_STATS = 100;
/** Maximum number of distinct upstream error-reason buckets retained in memory. */
export declare const MAX_ERROR_REASON_STATS = 50;
/** Maximum character length kept for normalized error sample messages. */
export declare const MAX_ERROR_SAMPLE_LENGTH = 160;
/** Call role passed when recording the start of one upstream stream attempt. */
export type ModelCallRole = 'primary' | 'failover' | 'refusal-fallback';
/** Settled outcome passed when recording the end of one upstream stream attempt. */
export type ModelCallOutcome = 'success' | 'error' | 'refusal' | 'aborted';
/**
 * Stateful in-memory statistics tracker exposed via `FailoverRuntimeStatus.stats`.
 */
export declare class FailoverStatsTracker {
    private startedAt;
    private totalRequests;
    private totalModelCalls;
    private totalSuccessCalls;
    private totalUpstreamErrors;
    private totalFailoverSwitches;
    private successfulFailoverSwitches;
    private failedFailoverSwitches;
    private totalRoundRobinRotations;
    private totalRefusalFallbacks;
    private successfulRefusalFallbackCount;
    private failedRefusalFallbacks;
    private readonly models;
    private readonly reasons;
    /**
     * @param startedAt - epoch milliseconds when collection starts.
     */
    constructor(startedAt: number);
    /** Total successful one-shot refusal fallback invocations since start or reset. */
    get successfulRefusalFallbacks(): number;
    private getOrCreateModel;
    /**
     * Record one logical streaming request entering the middleware.
     * @param roundRobinRotated - whether round-robin selected a route other than the original request route.
     */
    recordRequest(roundRobinRotated: boolean): void;
    /**
     * Record the start of one upstream model stream invocation.
     * @param provider - provider route id.
     * @param model - model id on that provider.
     * @param kind - whether the attempt is a primary request, failover switch, or refusal fallback.
     * @param now - current epoch milliseconds.
     */
    recordModelCallStart(provider: string, model: string, kind: ModelCallRole, now: number): void;
    /**
     * Record the final outcome for one upstream model stream invocation.
     * @param provider - provider route id.
     * @param model - model id on that provider.
     * @param outcome - settled stream outcome.
     */
    recordModelCallOutcome(provider: string, model: string, outcome: ModelCallOutcome): void;
    /**
     * Record one upstream error or content refusal in the grouped reason table.
     * @param params - classification, HTTP status, code, diagnostic message, route, and timestamp.
     */
    recordUpstreamError(params: {
        readonly kind: UpstreamErrorKind;
        readonly status?: number;
        readonly code: string;
        readonly message: string;
        readonly provider: string;
        readonly model: string;
        readonly now: number;
    }): void;
    /**
     * Record whether a failover-switched attempt succeeded.
     * @param succeeded - `true` when the failover target finished without error or abort.
     */
    recordFailoverSwitchOutcome(succeeded: boolean): void;
    /**
     * Record whether a one-shot refusal fallback attempt succeeded.
     * @param succeeded - `true` when the fallback model finished without error or abort.
     */
    recordRefusalFallbackOutcome(succeeded: boolean): void;
    /**
     * Clear all counters, model breakdowns, and error-reason buckets.
     * @param now - epoch milliseconds recorded as the new `startedAt`.
     */
    reset(now: number): void;
    /**
     * Produce a detached, sorted statistics snapshot suitable for Remote transport.
     * @returns snapshot of all counters, model call rows, and error-reason buckets.
     */
    snapshot(): FailoverStatistics;
}
//# sourceMappingURL=stats.d.ts.map