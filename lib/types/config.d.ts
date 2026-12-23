/**
 * Schemastery configuration schema, defaults, and snapshot normalization for
 * `@deepseek-ai/dsh-llm-failover`.
 *
 * @module @deepseek-ai/dsh-llm-failover/config
 */
import type { Volatile } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { FailoverSettings, FailoverStrategy } from './types.ts';
/** Default HTTP status codes that trigger automatic failover polling. */
export declare const DEFAULT_TRIGGER_STATUSES: readonly number[];
/** Default provider-neutral failure codes that trigger automatic failover polling. */
export declare const DEFAULT_TRIGGER_CODES: readonly string[];
/** Default maximum number of enabled targets admitted to the polling pool. */
export declare const DEFAULT_MAX_TARGETS = 3;
/** Default cooldown duration in milliseconds after a target fails. */
export declare const DEFAULT_COOLDOWN_MS = 60000;
/** Default background upstream model refresh interval in milliseconds (5 minutes). */
export declare const DEFAULT_MODEL_REFRESH_INTERVAL_MS = 300000;
/** Maximum allowed cooldown duration in milliseconds (1 hour). */
export declare const MAX_COOLDOWN_MS = 3600000;
/** Maximum allowed number of active targets in the polling pool. */
export declare const MAX_TARGETS_LIMIT = 50;
/** Raw target slot shape accepted by Schemastery before normalization. */
export interface FailoverTargetConfig {
    /** Unique slot identifier within the polling list. */
    id: string;
    /** Provider route id owning the target model. */
    provider: string;
    /** Model identifier sent to the provider route. */
    model: string;
    /** Optional reasoning effort override passed to models that support it. */
    reasoningEffort?: string | undefined;
    /** Optional display label shown in the failover configuration panel. */
    label?: string | undefined;
    /** Whether this slot participates in the active polling pool. */
    enabled?: boolean | undefined;
}
/** Raw refusal-fallback shape accepted by Schemastery before normalization. */
export interface RefusalFallbackConfig {
    /** Whether temporary fallback substitution runs on content moderation refusals. */
    enabled?: boolean | undefined;
    /** Provider route id for the fallback model invoked on refusal. */
    provider?: string | undefined;
    /** Model identifier invoked once for the refused request before returning to the original model. */
    model?: string | undefined;
    /** Optional reasoning effort override applied only to the fallback call. */
    reasoningEffort?: string | undefined;
    /** Extra case-insensitive keywords matched against upstream refusal messages or codes. */
    customKeywords?: string[] | undefined;
}
/** Live plugin configuration exposed via Cordis volatile fields and Settings forms. */
export interface Config {
    /** Master switch controlling whether failover middleware intercepts requests. */
    enabled: Volatile<boolean>;
    /** Polling strategy: sequential `failover` or rotating `round-robin`. */
    strategy: Volatile<FailoverStrategy>;
    /** Maximum number of enabled targets included in the active polling pool. */
    maxTargets: Volatile<number>;
    /** HTTP status codes (400–599) that trigger switching to the next target. */
    triggerStatuses: Volatile<number[]>;
    /** Provider-neutral failure codes that trigger switching to the next target. */
    triggerCodes: Volatile<string[]>;
    /** Target cooldown duration in milliseconds following a trigger failure. */
    cooldownMs: Volatile<number>;
    /** Whether upstream `/models` endpoints are pulled automatically. */
    autoPullModels: Volatile<boolean>;
    /** Periodic upstream model refresh interval in milliseconds (`0` disables timer). */
    modelRefreshIntervalMs: Volatile<number>;
    /** Ordered polling list; entries may share a provider with different models. */
    targets: Volatile<FailoverTargetConfig[]>;
    /** One-shot fallback model invoked on content safety or moderation refusals before returning to the original model. */
    refusalFallback: Volatile<RefusalFallbackConfig>;
}
/** Runtime Schemastery schema for {@link Config}; all top-level fields update live. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    enabled: z<boolean, boolean, "volatile-defined">;
    strategy: z<"failover" | "round-robin", "failover" | "round-robin", "volatile-defined">;
    maxTargets: z<number, number, "volatile-defined">;
    triggerStatuses: z<NoInfer<number[]>, NoInfer<number[]>, "volatile-defined">;
    triggerCodes: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    cooldownMs: z<number, number, "volatile-defined">;
    autoPullModels: z<boolean, boolean, "volatile-defined">;
    modelRefreshIntervalMs: z<number, number, "volatile-defined">;
    targets: z<NoInfer<({
        id?: string | null;
        provider?: string | null;
        model?: string | null;
        reasoningEffort?: string | null;
        label?: string | null;
        enabled?: boolean | null;
    } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
        id: z<string, string, "defined">;
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
        label: z<string, string, "plain">;
        enabled: z<boolean, boolean, "defined">;
    }>>[]>, "volatile-defined">;
    refusalFallback: z<NoInfer<Schemastery.ObjectS<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
        customKeywords: z<string[], string[], "defined">;
    }>>>, NoInfer<Schemastery.ObjectT<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
        customKeywords: z<string[], string[], "defined">;
    }>>>, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    enabled: z<boolean, boolean, "volatile-defined">;
    strategy: z<"failover" | "round-robin", "failover" | "round-robin", "volatile-defined">;
    maxTargets: z<number, number, "volatile-defined">;
    triggerStatuses: z<NoInfer<number[]>, NoInfer<number[]>, "volatile-defined">;
    triggerCodes: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    cooldownMs: z<number, number, "volatile-defined">;
    autoPullModels: z<boolean, boolean, "volatile-defined">;
    modelRefreshIntervalMs: z<number, number, "volatile-defined">;
    targets: z<NoInfer<({
        id?: string | null;
        provider?: string | null;
        model?: string | null;
        reasoningEffort?: string | null;
        label?: string | null;
        enabled?: boolean | null;
    } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
        id: z<string, string, "defined">;
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
        label: z<string, string, "plain">;
        enabled: z<boolean, boolean, "defined">;
    }>>[]>, "volatile-defined">;
    refusalFallback: z<NoInfer<Schemastery.ObjectS<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
        customKeywords: z<string[], string[], "defined">;
    }>>>, NoInfer<Schemastery.ObjectT<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
        customKeywords: z<string[], string[], "defined">;
    }>>>, "volatile-defined">;
}>>, "plain">;
/**
 * Read a consistent detached snapshot of all volatile failover config fields.
 * @param config - live plugin configuration object.
 * @returns normalized settings snapshot valid for a single operation.
 */
export declare function snapshotConfig(config: Config): FailoverSettings;
//# sourceMappingURL=config.d.ts.map