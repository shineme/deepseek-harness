/**
 * Schemastery configuration schema, defaults, and snapshot normalization for
 * `@deepseek-ai/dsh-llm-failover`.
 *
 * @module @deepseek-ai/dsh-llm-failover/config
 */
import z from '@deepseek-ai/schemastery';
/** Default HTTP status codes that trigger automatic failover polling. */
export const DEFAULT_TRIGGER_STATUSES = Object.freeze([429, 500, 403, 502, 503, 504]);
/** Default provider-neutral failure codes that trigger automatic failover polling. */
export const DEFAULT_TRIGGER_CODES = Object.freeze([
    'RATE_LIMIT',
    'SERVER',
    'AUTH',
    'QUOTA',
    'TIMEOUT',
    'TRANSPORT',
    'EMPTY_RESPONSE',
]);
/** Default maximum number of enabled targets admitted to the polling pool. */
export const DEFAULT_MAX_TARGETS = 3;
/** Default cooldown duration in milliseconds after a target fails. */
export const DEFAULT_COOLDOWN_MS = 60_000;
/** Default background upstream model refresh interval in milliseconds (5 minutes). */
export const DEFAULT_MODEL_REFRESH_INTERVAL_MS = 300_000;
/** Maximum allowed cooldown duration in milliseconds (1 hour). */
export const MAX_COOLDOWN_MS = 3_600_000;
/** Maximum allowed number of active targets in the polling pool. */
export const MAX_TARGETS_LIMIT = 50;
const TargetSchema = z.object({
    id: z.string().required(),
    provider: z.string().required(),
    model: z.string().required(),
    reasoningEffort: z.string(),
    label: z.string(),
    enabled: z.boolean().default(true),
});
const RefusalFallbackSchema = z.object({
    enabled: z.boolean().default(false),
    provider: z.string().default(''),
    model: z.string().default(''),
    reasoningEffort: z.string(),
    customKeywords: z.array(z.string()).default([]),
});
/** Runtime Schemastery schema for {@link Config}; all top-level fields update live. */
export const Config = z.object({
    enabled: z.boolean().default(true).volatile(),
    strategy: z.union([z.const('failover'), z.const('round-robin')]).default('failover').volatile(),
    maxTargets: z.number().step(1).min(1).max(MAX_TARGETS_LIMIT).default(DEFAULT_MAX_TARGETS).volatile(),
    triggerStatuses: z.array(z.number().step(1).min(400).max(599)).default([...DEFAULT_TRIGGER_STATUSES]).volatile(),
    triggerCodes: z.array(z.string()).default([...DEFAULT_TRIGGER_CODES]).volatile(),
    cooldownMs: z.number().step(1).min(0).max(MAX_COOLDOWN_MS).default(DEFAULT_COOLDOWN_MS).volatile(),
    autoPullModels: z.boolean().default(true).volatile(),
    modelRefreshIntervalMs: z.number().step(1).min(0).max(86_400_000).default(DEFAULT_MODEL_REFRESH_INTERVAL_MS).volatile(),
    targets: z.array(TargetSchema).default([]).volatile(),
    refusalFallback: RefusalFallbackSchema.default({
        enabled: false,
        provider: '',
        model: '',
        customKeywords: [],
    }).volatile(),
});
/**
 * Normalize one raw target config entry into a detached {@link FailoverTarget}.
 * @param raw - raw config entry.
 * @returns normalized target omitting empty optional string fields.
 */
function normalizeTarget(raw) {
    const reasoningEffort = raw.reasoningEffort?.trim();
    const label = raw.label?.trim();
    return {
        id: raw.id.trim(),
        provider: raw.provider.trim(),
        model: raw.model.trim(),
        ...reasoningEffort !== undefined && reasoningEffort.length > 0 ? { reasoningEffort } : {},
        ...label !== undefined && label.length > 0 ? { label } : {},
        enabled: raw.enabled ?? true,
    };
}
function normalizeRefusalFallback(raw) {
    const reasoningEffort = raw?.reasoningEffort?.trim();
    const keywords = [];
    const seen = new Set();
    for (const item of raw?.customKeywords ?? []) {
        const trimmed = item.trim();
        const key = trimmed.toLowerCase();
        if (trimmed.length > 0 && !seen.has(key)) {
            seen.add(key);
            keywords.push(trimmed);
        }
    }
    return {
        enabled: Boolean(raw?.enabled),
        provider: (raw?.provider ?? '').trim(),
        model: (raw?.model ?? '').trim(),
        ...reasoningEffort !== undefined && reasoningEffort.length > 0 ? { reasoningEffort } : {},
        customKeywords: keywords,
    };
}
/**
 * Read a consistent detached snapshot of all volatile failover config fields.
 * @param config - live plugin configuration object.
 * @returns normalized settings snapshot valid for a single operation.
 */
export function snapshotConfig(config) {
    const rawStatuses = config.triggerStatuses.get();
    const statuses = [];
    const seenStatuses = new Set();
    for (const status of rawStatuses) {
        if (Number.isInteger(status) && status >= 400 && status <= 599 && !seenStatuses.has(status)) {
            seenStatuses.add(status);
            statuses.push(status);
        }
    }
    const rawCodes = config.triggerCodes.get();
    const codes = [];
    const seenCodes = new Set();
    for (const code of rawCodes) {
        const trimmed = code.trim();
        if (trimmed.length > 0 && !seenCodes.has(trimmed)) {
            seenCodes.add(trimmed);
            codes.push(trimmed);
        }
    }
    const maxTargetsRaw = config.maxTargets.get();
    const maxTargets = Number.isInteger(maxTargetsRaw)
        ? Math.max(1, Math.min(MAX_TARGETS_LIMIT, maxTargetsRaw))
        : DEFAULT_MAX_TARGETS;
    const cooldownRaw = config.cooldownMs.get();
    const cooldownMs = Number.isFinite(cooldownRaw)
        ? Math.max(0, Math.min(MAX_COOLDOWN_MS, Math.trunc(cooldownRaw)))
        : DEFAULT_COOLDOWN_MS;
    const refreshRaw = config.modelRefreshIntervalMs.get();
    const modelRefreshIntervalMs = Number.isFinite(refreshRaw)
        ? Math.max(0, Math.min(86_400_000, Math.trunc(refreshRaw)))
        : DEFAULT_MODEL_REFRESH_INTERVAL_MS;
    const rawTargets = config.targets.get();
    const targets = rawTargets.map(normalizeTarget);
    const refusalFallback = normalizeRefusalFallback(config.refusalFallback.get());
    return {
        enabled: config.enabled.get(),
        strategy: config.strategy.get() === 'round-robin' ? 'round-robin' : 'failover',
        maxTargets,
        triggerStatuses: statuses,
        triggerCodes: codes,
        cooldownMs,
        autoPullModels: config.autoPullModels.get(),
        modelRefreshIntervalMs,
        targets,
        refusalFallback,
    };
}
//# sourceMappingURL=config.js.map