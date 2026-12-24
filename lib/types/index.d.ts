/**
 * Multi-LLM and multi-model failover polling middleware, one-shot content
 * refusal fallback, runtime status service, and automatic upstream model
 * discovery for DeepSeek Harness.
 *
 * @module @deepseek-ai/dsh-llm-failover
 */
import { Service, type Context } from '@deepseek-ai/cordis';
import type { RequestFinishAction } from '@deepseek-ai/dsh-agent';
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { Config } from './config.ts';
import type { AdoptUpstreamModelResult, FailoverRuntimeStatus, ProviderUpstreamModelsSnapshot, PulledUpstreamModel } from './types.ts';
export { Config, DEFAULT_COOLDOWN_MS, DEFAULT_MAX_TARGETS, DEFAULT_MODEL_REFRESH_INTERVAL_MS, DEFAULT_TRIGGER_CODES, DEFAULT_TRIGGER_STATUSES, MAX_COOLDOWN_MS, MAX_TARGETS_LIMIT, snapshotConfig, } from './config.ts';
export type { FailoverTargetConfig, RefusalFallbackConfig } from './config.ts';
export { extractHttpStatus, hasRefusalFallback, isContentRefusal, isContextWindowExceeded, shouldFailover, } from './matcher.ts';
export { activePoolOf, effectiveCooldownMs, FailoverPool, MAX_RECENT_EVENTS, targetKeyOf } from './pool.ts';
export type { AttemptCandidate } from './pool.ts';
export { FailoverStatsTracker, MAX_ERROR_REASON_STATS, MAX_ERROR_SAMPLE_LENGTH, MAX_MODEL_CALL_STATS, } from './stats.ts';
export type { ModelCallOutcome, ModelCallRole } from './stats.ts';
export { buildListingUrl, parseUpstreamModelsPayload, UpstreamModelPuller } from './upstream-puller.ts';
export type { UpstreamPullerOptions } from './upstream-puller.ts';
export type * from './types.ts';
interface StreamRoute {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
/** Legacy DSH <=0.3.0-rc.4 `agent/request-error` payload shape. */
interface LegacyAgentRequestErrorPayload {
    readonly agent: {
        readonly session: {
            readonly id: string;
        };
        readonly model: {
            current(): StreamRoute | undefined;
        };
    };
    readonly turn: number;
    readonly step: number;
    readonly provider: string;
    readonly failure: LlmFailure;
    readonly retryPolicy: unknown;
    readonly signal: AbortSignal;
}
declare module '@deepseek-ai/cordis' {
    interface Context {
        /** Failover polling status, health reset, and upstream model discovery service. */
        llmFailover: LlmFailoverService;
    }
    interface Events {
        /** Legacy DSH <=0.3.0-rc.4 request-error waterfall replaced by `agent/request-finish` in 0.3.0-rc.5. */
        'agent/request-error'(payload: LegacyAgentRequestErrorPayload, next: () => Promise<RequestFinishAction>): Promise<RequestFinishAction>;
    }
}
/** Non-serializable hooks used to make timing and transport deterministic in tests. */
export interface FailoverInternals {
    /** Custom `fetch` used when pulling upstream `/models` endpoints. */
    readonly fetch?: typeof globalThis.fetch;
    /** Clock callback in epoch milliseconds; defaults to `Date.now`. */
    readonly now?: () => number;
    /** Disable initial background upstream pull on service startup (defaults to `true`). */
    readonly autoPullOnStart?: boolean;
    /** Debounce interval in milliseconds for adapter/credential update pulls (defaults to 500). */
    readonly pullDebounceMs?: number;
}
/**
 * Failover polling and upstream model discovery service (`ctx.llmFailover`).
 * Intercepts `llm/stream` calls to rotate through configured LLM provider/model
 * targets on matching upstream failures (for example HTTP 429, 500, and 403),
 * and performs one-shot substitution when an upstream route refuses under
 * content safety or moderation before returning to the original model.
 */
export declare class LlmFailoverService extends TypertRemoteService {
    private readonly config;
    static inject: string[];
    static Config: import("@deepseek-ai/schemastery").default<Schemastery.ObjectS<NoInfer<{
        enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "volatile-defined">;
        strategy: import("@deepseek-ai/schemastery").default<"failover" | "round-robin", "failover" | "round-robin", "volatile-defined">;
        maxTargets: import("@deepseek-ai/schemastery").default<number, number, "volatile-defined">;
        triggerStatuses: import("@deepseek-ai/schemastery").default<NoInfer<number[]>, NoInfer<number[]>, "volatile-defined">;
        triggerCodes: import("@deepseek-ai/schemastery").default<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
        cooldownMs: import("@deepseek-ai/schemastery").default<number, number, "volatile-defined">;
        autoPullModels: import("@deepseek-ai/schemastery").default<boolean, boolean, "volatile-defined">;
        modelRefreshIntervalMs: import("@deepseek-ai/schemastery").default<number, number, "volatile-defined">;
        targets: import("@deepseek-ai/schemastery").default<NoInfer<({
            id?: string | null;
            provider?: string | null;
            model?: string | null;
            reasoningEffort?: string | null;
            label?: string | null;
            enabled?: boolean | null;
        } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
            id: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            provider: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            model: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            reasoningEffort: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            label: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "defined">;
        }>>[]>, "volatile-defined">;
        refusalFallback: import("@deepseek-ai/schemastery").default<NoInfer<Schemastery.ObjectS<NoInfer<{
            enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "defined">;
            provider: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            model: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            reasoningEffort: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            customKeywords: import("@deepseek-ai/schemastery").default<string[], string[], "defined">;
        }>>>, NoInfer<Schemastery.ObjectT<NoInfer<{
            enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "defined">;
            provider: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            model: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            reasoningEffort: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            customKeywords: import("@deepseek-ai/schemastery").default<string[], string[], "defined">;
        }>>>, "volatile-defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "volatile-defined">;
        strategy: import("@deepseek-ai/schemastery").default<"failover" | "round-robin", "failover" | "round-robin", "volatile-defined">;
        maxTargets: import("@deepseek-ai/schemastery").default<number, number, "volatile-defined">;
        triggerStatuses: import("@deepseek-ai/schemastery").default<NoInfer<number[]>, NoInfer<number[]>, "volatile-defined">;
        triggerCodes: import("@deepseek-ai/schemastery").default<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
        cooldownMs: import("@deepseek-ai/schemastery").default<number, number, "volatile-defined">;
        autoPullModels: import("@deepseek-ai/schemastery").default<boolean, boolean, "volatile-defined">;
        modelRefreshIntervalMs: import("@deepseek-ai/schemastery").default<number, number, "volatile-defined">;
        targets: import("@deepseek-ai/schemastery").default<NoInfer<({
            id?: string | null;
            provider?: string | null;
            model?: string | null;
            reasoningEffort?: string | null;
            label?: string | null;
            enabled?: boolean | null;
        } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
            id: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            provider: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            model: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            reasoningEffort: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            label: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "defined">;
        }>>[]>, "volatile-defined">;
        refusalFallback: import("@deepseek-ai/schemastery").default<NoInfer<Schemastery.ObjectS<NoInfer<{
            enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "defined">;
            provider: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            model: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            reasoningEffort: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            customKeywords: import("@deepseek-ai/schemastery").default<string[], string[], "defined">;
        }>>>, NoInfer<Schemastery.ObjectT<NoInfer<{
            enabled: import("@deepseek-ai/schemastery").default<boolean, boolean, "defined">;
            provider: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            model: import("@deepseek-ai/schemastery").default<string, string, "defined">;
            reasoningEffort: import("@deepseek-ai/schemastery").default<string, string, "plain">;
            customKeywords: import("@deepseek-ai/schemastery").default<string[], string[], "defined">;
        }>>>, "volatile-defined">;
    }>>, "plain">;
    private readonly pool;
    private readonly stats;
    private readonly puller;
    private readonly now;
    private readonly autoPullOnStart;
    private readonly pullDebounceMs;
    private readonly internalDispatches;
    private readonly pendingMidStreamRefusal;
    private readonly pendingMidStreamRefusalBySession;
    private readonly pendingContextFallback;
    private readonly pendingContextFallbackBySession;
    private readonly lastStreamRouteBySignal;
    private readonly midStreamRefusalRetriedSteps;
    private refreshTimer;
    private debounceTimer;
    private currentRefreshIntervalMs;
    private disposed;
    /**
     * @param ctx - Host plugin context carrying `llm`.
     * @param config - live volatile failover configuration.
     * @param internals - optional non-serializable transport and clock hooks.
     */
    constructor(ctx: Context, config: Config, internals?: FailoverInternals);
    protected [Service.init](): void;
    private emitStatusUpdated;
    private syncRefreshTimer;
    private scheduleDebouncedPull;
    private triggerBackgroundPull;
    private handleMidStreamRefusalFailure;
    private handleAgentRequestFinish;
    private handleLegacyAgentRequestError;
    private resolveContextWindow;
    private findLargerContextFallback;
    private handleAgentPreStep;
    private consumePendingContextFallback;
    private executeContextOverride;
    private consumePendingMidStreamRefusal;
    private handleStream;
    private observePassthroughStream;
    private executeRefusalOverride;
    private executeWithFailover;
    /**
     * Read the live failover runtime status, target health, recent switches, and
     * cached upstream model lists.
     * @returns detached runtime status snapshot.
     */
    getStatus(): FailoverRuntimeStatus;
    /**
     * Pull upstream models for one provider route and update the shared cache.
     * @param provider - registered or configured provider route id.
     * @param force - bypass cached upstream results when `true`.
     * @returns updated provider model snapshot.
     */
    pullUpstreamModels(provider: string, force?: boolean): Promise<ProviderUpstreamModelsSnapshot>;
    /**
     * Pull upstream models for every registered provider and every provider
     * referenced by configured failover targets or the refusal fallback target.
     * @returns updated snapshot map keyed by provider id.
     */
    pullAllUpstreamModels(): Promise<Record<string, ProviderUpstreamModelsSnapshot>>;
    /**
     * Reset health and cooldown state for one target slot id, or all routes when omitted.
     * @param targetId - optional configured slot id.
     * @returns updated runtime status snapshot.
     */
    resetHealth(targetId?: string): FailoverRuntimeStatus;
    /**
     * Clear cumulative failover statistics, model call breakdowns, error-reason
     * buckets, and recent transition logs without clearing active cooldowns.
     * @returns updated runtime status snapshot.
     */
    resetStats(): FailoverRuntimeStatus;
    /**
     * Append a pulled upstream model to a provider's explicit `models` list in
     * settings when one exists and does not already include `model.id`. This lets
     * adapters such as `llm-pi-ai` route to newly discovered upstream models
     * without manual duplication in Settings -> Models.
     * @param provider - configurable provider route id.
     * @param model - pulled upstream model metadata to adopt.
     * @returns whether the provider settings list was modified.
     */
    adoptUpstreamModel(provider: string, model: PulledUpstreamModel): Promise<AdoptUpstreamModelResult>;
}
/** Plugin name used by Cordis Loader metadata. */
export declare const name = "llm-failover";
/** Required Cordis services for {@link LlmFailoverService}. */
export declare const inject: string[];
export default LlmFailoverService;
//# sourceMappingURL=index.d.ts.map