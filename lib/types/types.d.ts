/**
 * Browser-safe types, Cordis event declarations, and Remote error details for
 * `@deepseek-ai/dsh-llm-failover`.
 *
 * @module @deepseek-ai/dsh-llm-failover/types
 */
declare module '@deepseek-ai/cordis' {
    interface Events {
        /**
         * Emitted whenever failover runtime health, cooldowns, recent switch events,
         * or cached upstream model lists change.
         * @mode emit
         */
        'llm-failover/status-updated'(): void;
    }
}
declare module '@deepseek-ai/dsh-typert-protocol' {
    interface RemoteErrorDetailsMap {
        /** Pulling upstream models for a provider failed. */
        'llm-failover/pull-failed': {
            readonly provider: string;
        };
        /** The requested provider is neither registered nor declared in the directory. */
        'llm-failover/provider-not-found': {
            readonly provider: string;
        };
    }
}
/** Selection policy across enabled targets in the active polling pool. */
export type FailoverStrategy = 'failover' | 'round-robin';
/** Reason a switch transition occurred between routes. */
export type FailoverSwitchTrigger = 'failover' | 'refusal';
/** One-shot fallback model invoked when an upstream route refuses under content moderation. */
export interface RefusalFallbackSettings {
    /** Whether temporary refusal substitution is enabled. */
    readonly enabled: boolean;
    /** Provider route id for the fallback model. */
    readonly provider: string;
    /** Model id invoked once for the refused request before returning to the original model. */
    readonly model: string;
    /** Optional reasoning effort override applied only to the fallback invocation. */
    readonly reasoningEffort?: string;
    /** Extra case-insensitive keywords matched against upstream failure message or code. */
    readonly customKeywords: readonly string[];
}
/** One configured LLM route slot in the failover polling list. */
export interface FailoverTarget {
    /** Stable slot identifier used for ordering, editing, and health tracking. */
    readonly id: string;
    /** Registered or configured LLM provider route id. */
    readonly provider: string;
    /** Model id on that provider; multiple entries may share a provider with different models. */
    readonly model: string;
    /** Optional reasoning effort override applied only when dispatching this slot. */
    readonly reasoningEffort?: string;
    /** Optional display label shown in the configuration panel. */
    readonly label?: string;
    /** Whether this slot participates in the active polling pool. */
    readonly enabled: boolean;
}
/** Resolved runtime snapshot of all live failover plugin settings. */
export interface FailoverSettings {
    /** Master enable flag; when false, requests bypass failover middleware. */
    readonly enabled: boolean;
    /** Strategy selecting the order in which pool targets are tried. */
    readonly strategy: FailoverStrategy;
    /** Maximum number of enabled targets admitted to the active polling pool. */
    readonly maxTargets: number;
    /** HTTP status codes (400–599) that trigger switching to the next target. */
    readonly triggerStatuses: readonly number[];
    /** Provider-neutral `LlmFailure.code` values that trigger switching to the next target. */
    readonly triggerCodes: readonly string[];
    /** Cooldown duration in milliseconds applied to a failed target before retrying it. */
    readonly cooldownMs: number;
    /** Whether upstream `/models` endpoints are pulled automatically. */
    readonly autoPullModels: boolean;
    /** Background refresh interval in milliseconds for upstream models (`0` disables timer). */
    readonly modelRefreshIntervalMs: number;
    /** Ordered list of configured provider/model slots. */
    readonly targets: readonly FailoverTarget[];
    /** One-shot fallback model settings used on content safety / moderation refusals. */
    readonly refusalFallback: RefusalFallbackSettings;
}
/** One model entry discovered from an upstream endpoint or adapter catalog. */
export interface PulledUpstreamModel {
    /** Provider-scoped model identifier. */
    readonly id: string;
    /** Human-readable display name. */
    readonly name: string;
    /** Maximum combined context window in tokens, when disclosed. */
    readonly contextWindow?: number;
    /** Maximum output tokens, when disclosed. */
    readonly maxTokens?: number;
    /** Supported input modalities, when disclosed. */
    readonly inputModalities?: readonly string[];
    /** Selectable reasoning effort identifiers, when disclosed. */
    readonly reasoningEfforts?: readonly string[];
    /** Default reasoning effort identifier, when disclosed. */
    readonly defaultReasoningEffort?: string;
}
/** Source backing a provider's cached model list. */
export type UpstreamModelsSource = 'upstream' | 'catalog' | 'empty';
/** Cached upstream model discovery state for one provider route. */
export interface ProviderUpstreamModelsSnapshot {
    /** Provider route id. */
    readonly provider: string;
    /** Provider display name. */
    readonly providerName: string;
    /** Discovered models in upstream or catalog order. */
    readonly models: readonly PulledUpstreamModel[];
    /** Whether models came from a live upstream endpoint, adapter catalog fallback, or nothing. */
    readonly source: UpstreamModelsSource;
    /** Epoch milliseconds of the last completed pull attempt, or `null` before first pull. */
    readonly fetchedAt: number | null;
    /** Whether a pull is currently in flight for this provider. */
    readonly fetching: boolean;
    /** Upstream listing URL queried, when resolved. */
    readonly endpointUrl?: string;
    /** Human-readable diagnostic from the latest failed upstream pull, if any. */
    readonly error?: string;
}
/** Runtime health projection for one configured failover target slot. */
export interface FailoverTargetHealth {
    /** Configured slot id. */
    readonly id: string;
    /** Provider route id. */
    readonly provider: string;
    /** Model id on that provider. */
    readonly model: string;
    /** Optional slot label. */
    readonly label?: string;
    /** Whether the slot is enabled in config. */
    readonly enabled: boolean;
    /** Whether the slot is within the first `maxTargets` enabled entries. */
    readonly activeInPool: boolean;
    /** Whether the slot is currently outside cooldown. */
    readonly healthy: boolean;
    /** Cooldown expiry epoch milliseconds, or `null` when healthy. */
    readonly cooldownUntil: number | null;
    /** Consecutive matching upstream failures recorded for this route. */
    readonly consecutiveFailures: number;
    /** Total successful completions recorded for this route. */
    readonly successCount: number;
    /** Latest HTTP status observed on failure, when available. */
    readonly lastStatus?: number;
    /** Latest failure code observed, when available. */
    readonly lastErrorCode?: string;
    /** Latest failure message observed, when available. */
    readonly lastErrorMessage?: string;
    /** Timestamp of latest recorded failure, or `null`. */
    readonly lastErrorAt: number | null;
    /** Timestamp of latest recorded success, or `null`. */
    readonly lastSuccessAt: number | null;
}
/** Record of one automatic failover or refusal-substitution transition between routes. */
export interface FailoverSwitchEvent {
    /** Epoch milliseconds when the switch completed or settled. */
    readonly timestamp: number;
    /** Provider that failed or refused. */
    readonly fromProvider: string;
    /** Model that failed or refused. */
    readonly fromModel: string;
    /** Provider selected next. */
    readonly toProvider: string;
    /** Model selected next. */
    readonly toModel: string;
    /** HTTP status of the failing attempt, when available. */
    readonly status?: number;
    /** Machine-readable failure code of the failing attempt. */
    readonly code: string;
    /** Diagnostic message from the failing attempt. */
    readonly message: string;
    /** Whether the selected target completed without a stream error. */
    readonly succeeded: boolean;
    /** Whether this transition came from error failover or one-shot refusal fallback. */
    readonly trigger?: FailoverSwitchTrigger;
}
/** Classification of a recorded upstream error reason. */
export type UpstreamErrorKind = 'failover' | 'refusal' | 'other';
/** Per-model invocation and outcome statistics tracked since startup or last reset. */
export interface ModelCallStats {
    /** Provider route id. */
    readonly provider: string;
    /** Model id invoked on that provider. */
    readonly model: string;
    /** Total stream invocations initiated for this provider/model pair. */
    readonly totalCalls: number;
    /** Streams completing with a non-error, non-aborted finish reason. */
    readonly successCalls: number;
    /** Streams failing with a non-refusal upstream error. */
    readonly errorCalls: number;
    /** Streams failing with a content safety / moderation refusal. */
    readonly refusalCalls: number;
    /** Streams aborted before completing. */
    readonly abortedCalls: number;
    /** Invocations routed to this model as a failover switch target. */
    readonly failoverInCount: number;
    /** Invocations routed to this model as a one-shot refusal fallback target. */
    readonly refusalFallbackInCount: number;
    /** Epoch milliseconds when this model was last invoked, or `null` if never recorded. */
    readonly lastCalledAt: number | null;
}
/** Aggregated upstream error reason grouped by category, HTTP status, and error code. */
export interface UpstreamErrorReasonStats {
    /** Stable grouping key (`${kind}:${status ?? 'none'}:${code}`). */
    readonly key: string;
    /** Whether the error triggered failover, refusal fallback, or neither. */
    readonly kind: UpstreamErrorKind;
    /** HTTP status code extracted from the failure, when available. */
    readonly status?: number;
    /** Machine-readable failure code from the adapter or upstream. */
    readonly code: string;
    /** Normalized, truncated diagnostic message from the latest occurrence. */
    readonly sampleMessage: string;
    /** Number of occurrences recorded since startup or last reset. */
    readonly count: number;
    /** Epoch milliseconds of the latest occurrence. */
    readonly lastSeenAt: number;
    /** Route (`provider/model`) where the latest occurrence happened. */
    readonly lastRoute: string;
}
/** Cumulative failover, rotation, error-reason, model-call, and refusal statistics. */
export interface FailoverStatistics {
    /** Epoch milliseconds when statistics collection started or was last reset. */
    readonly startedAt: number;
    /** Total logical streaming requests observed while the middleware was enabled. */
    readonly totalRequests: number;
    /** Total upstream model stream invocations across primary, failover, and refusal-fallback calls. */
    readonly totalModelCalls: number;
    /** Total model invocations that completed successfully. */
    readonly totalSuccessCalls: number;
    /** Total model invocations that failed with an error or content refusal. */
    readonly totalUpstreamErrors: number;
    /** Total failover switches initiated to a secondary target after an upstream error. */
    readonly totalFailoverSwitches: number;
    /** Failover switch attempts that completed successfully. */
    readonly successfulFailoverSwitches: number;
    /** Failover switch attempts that failed, refused, or aborted. */
    readonly failedFailoverSwitches: number;
    /** Total requests where round-robin rotated away from the originally requested route. */
    readonly totalRoundRobinRotations: number;
    /** Total one-shot refusal fallback invocations initiated after a content refusal. */
    readonly totalRefusalFallbacks: number;
    /** One-shot refusal fallback invocations that completed successfully. */
    readonly successfulRefusalFallbacks: number;
    /** One-shot refusal fallback invocations that failed or aborted. */
    readonly failedRefusalFallbacks: number;
    /** Per-model invocation breakdown sorted by total calls descending. */
    readonly modelCalls: readonly ModelCallStats[];
    /** Aggregated upstream error reasons sorted by occurrence count descending. */
    readonly errorReasons: readonly UpstreamErrorReasonStats[];
}
/** Combined runtime status returned by the `llmFailover` Remote namespace. */
export interface FailoverRuntimeStatus {
    /** Whether failover middleware is currently enabled. */
    readonly enabled: boolean;
    /** Active polling strategy. */
    readonly strategy: FailoverStrategy;
    /** Configured maximum active target count. */
    readonly maxTargets: number;
    /** Next index used by the `round-robin` strategy. */
    readonly activeCursor: number;
    /** Current refusal-fallback configuration snapshot. */
    readonly refusalFallback: RefusalFallbackSettings;
    /** Total successful one-shot refusal fallback invocations since service startup. */
    readonly refusalFallbackCount: number;
    /** Cumulative runtime usage, rotation, error-reason, and refusal statistics. */
    readonly stats: FailoverStatistics;
    /** Health projection for every configured target slot in order. */
    readonly targets: readonly FailoverTargetHealth[];
    /** Most recent failover transitions (newest first, capped). */
    readonly recentEvents: readonly FailoverSwitchEvent[];
    /** Cached upstream model lists keyed by provider id. */
    readonly upstreamCache: Readonly<Record<string, ProviderUpstreamModelsSnapshot>>;
}
/** Result returned when adopting a pulled upstream model into a provider's explicit settings list. */
export interface AdoptUpstreamModelResult {
    /** Whether the model was appended to the provider's explicit `models` array. */
    readonly adopted: boolean;
}
//# sourceMappingURL=types.d.ts.map