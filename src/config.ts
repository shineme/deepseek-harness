/**
 * Schemastery configuration schema, defaults, and snapshot normalization for
 * `@deepseek-ai/dsh-llm-failover`.
 *
 * @module @deepseek-ai/dsh-llm-failover/config
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {
  FailoverSettings,
  FailoverStrategy,
  FailoverTarget,
  RefusalFallbackSettings,
} from './types.ts'

/** Default HTTP status codes that trigger automatic failover polling. */
export const DEFAULT_TRIGGER_STATUSES: readonly number[] = Object.freeze([429, 500, 403, 502, 503, 504])

/** Default provider-neutral failure codes that trigger automatic failover polling. */
export const DEFAULT_TRIGGER_CODES: readonly string[] = Object.freeze([
  'RATE_LIMIT',
  'SERVER',
  'AUTH',
  'QUOTA',
  'TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
])

/** Default maximum number of enabled targets admitted to the polling pool. */
export const DEFAULT_MAX_TARGETS = 3

/** Default cooldown duration in milliseconds after a target fails. */
export const DEFAULT_COOLDOWN_MS = 60_000

/** Default background upstream model refresh interval in milliseconds (5 minutes). */
export const DEFAULT_MODEL_REFRESH_INTERVAL_MS = 300_000

/** Maximum allowed cooldown duration in milliseconds (1 hour). */
export const MAX_COOLDOWN_MS = 3_600_000

/** Maximum allowed number of active targets in the polling pool. */
export const MAX_TARGETS_LIMIT = 50

/** Raw target slot shape accepted by Schemastery before normalization. */
export interface FailoverTargetConfig {
  /** Unique slot identifier within the polling list. */
  id: string
  /** Provider route id owning the target model. */
  provider: string
  /** Model identifier sent to the provider route. */
  model: string
  /** Optional reasoning effort override passed to models that support it. */
  reasoningEffort?: string | undefined
  /** Optional display label shown in the failover configuration panel. */
  label?: string | undefined
  /** Whether this slot participates in the active polling pool. */
  enabled?: boolean | undefined
}

/** Raw refusal-fallback shape accepted by Schemastery before normalization. */
export interface RefusalFallbackConfig {
  /** Whether temporary fallback substitution runs on content moderation refusals. */
  enabled?: boolean | undefined
  /** Provider route id for the fallback model invoked on refusal. */
  provider?: string | undefined
  /** Model identifier invoked once for the refused request before returning to the original model. */
  model?: string | undefined
  /** Optional reasoning effort override applied only to the fallback call. */
  reasoningEffort?: string | undefined
  /** Extra case-insensitive keywords matched against upstream refusal messages or codes. */
  customKeywords?: string[] | undefined
}

/** Live plugin configuration exposed via Cordis volatile fields and Settings forms. */
export interface Config {
  /** Master switch controlling whether failover middleware intercepts requests. */
  enabled: Volatile<boolean>
  /** Polling strategy: sequential `failover` or rotating `round-robin`. */
  strategy: Volatile<FailoverStrategy>
  /** Maximum number of enabled targets included in the active polling pool. */
  maxTargets: Volatile<number>
  /** HTTP status codes (400–599) that trigger switching to the next target. */
  triggerStatuses: Volatile<number[]>
  /** Provider-neutral failure codes that trigger switching to the next target. */
  triggerCodes: Volatile<string[]>
  /** Target cooldown duration in milliseconds following a trigger failure. */
  cooldownMs: Volatile<number>
  /** Whether upstream `/models` endpoints are pulled automatically. */
  autoPullModels: Volatile<boolean>
  /** Periodic upstream model refresh interval in milliseconds (`0` disables timer). */
  modelRefreshIntervalMs: Volatile<number>
  /** Ordered polling list; entries may share a provider with different models. */
  targets: Volatile<FailoverTargetConfig[]>
  /** One-shot fallback model invoked on content safety or moderation refusals before returning to the original model. */
  refusalFallback: Volatile<RefusalFallbackConfig>
}

const TargetSchema = z.object({
  id: z.string().required(),
  provider: z.string().required(),
  model: z.string().required(),
  reasoningEffort: z.string(),
  label: z.string(),
  enabled: z.boolean().default(true),
})

const RefusalFallbackSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.string().default(''),
  model: z.string().default(''),
  reasoningEffort: z.string(),
  customKeywords: z.array(z.string()).default([]),
})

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
})

/**
 * Normalize one raw target config entry into a detached {@link FailoverTarget}.
 * @param raw - raw config entry.
 * @returns normalized target omitting empty optional string fields.
 */
function normalizeTarget(raw: FailoverTargetConfig): FailoverTarget {
  const reasoningEffort = raw.reasoningEffort?.trim()
  const label = raw.label?.trim()
  return {
    id: raw.id.trim(),
    provider: raw.provider.trim(),
    model: raw.model.trim(),
    ...reasoningEffort !== undefined && reasoningEffort.length > 0 ? { reasoningEffort } : {},
    ...label !== undefined && label.length > 0 ? { label } : {},
    enabled: raw.enabled ?? true,
  }
}

function normalizeRefusalFallback(
  raw: (Omit<RefusalFallbackConfig, 'customKeywords'> & { readonly customKeywords?: readonly string[] | undefined }) | undefined,
): RefusalFallbackSettings {
  const reasoningEffort = raw?.reasoningEffort?.trim()
  const keywords: string[] = []
  const seen = new Set<string>()
  for (const item of raw?.customKeywords ?? []) {
    const trimmed = item.trim()
    const key = trimmed.toLowerCase()
    if (trimmed.length > 0 && !seen.has(key)) {
      seen.add(key)
      keywords.push(trimmed)
    }
  }
  return {
    enabled: Boolean(raw?.enabled),
    provider: (raw?.provider ?? '').trim(),
    model: (raw?.model ?? '').trim(),
    ...reasoningEffort !== undefined && reasoningEffort.length > 0 ? { reasoningEffort } : {},
    customKeywords: keywords,
  }
}

/**
 * Read a consistent detached snapshot of all volatile failover config fields.
 * @param config - live plugin configuration object.
 * @returns normalized settings snapshot valid for a single operation.
 */
export function snapshotConfig(config: Config): FailoverSettings {
  const rawStatuses = config.triggerStatuses.get()
  const statuses: number[] = []
  const seenStatuses = new Set<number>()
  for (const status of rawStatuses) {
    if (Number.isInteger(status) && status >= 400 && status <= 599 && !seenStatuses.has(status)) {
      seenStatuses.add(status)
      statuses.push(status)
    }
  }

  const rawCodes = config.triggerCodes.get()
  const codes: string[] = []
  const seenCodes = new Set<string>()
  for (const code of rawCodes) {
    const trimmed = code.trim()
    if (trimmed.length > 0 && !seenCodes.has(trimmed)) {
      seenCodes.add(trimmed)
      codes.push(trimmed)
    }
  }

  const maxTargetsRaw = config.maxTargets.get()
  const maxTargets = Number.isInteger(maxTargetsRaw)
    ? Math.max(1, Math.min(MAX_TARGETS_LIMIT, maxTargetsRaw))
    : DEFAULT_MAX_TARGETS

  const cooldownRaw = config.cooldownMs.get()
  const cooldownMs = Number.isFinite(cooldownRaw)
    ? Math.max(0, Math.min(MAX_COOLDOWN_MS, Math.trunc(cooldownRaw)))
    : DEFAULT_COOLDOWN_MS

  const refreshRaw = config.modelRefreshIntervalMs.get()
  const modelRefreshIntervalMs = Number.isFinite(refreshRaw)
    ? Math.max(0, Math.min(86_400_000, Math.trunc(refreshRaw)))
    : DEFAULT_MODEL_REFRESH_INTERVAL_MS

  const rawTargets = config.targets.get()
  const targets = rawTargets.map(normalizeTarget)

  const refusalFallback = normalizeRefusalFallback(config.refusalFallback.get())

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
  }
}
