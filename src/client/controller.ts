/**
 * Staged settings controller and live runtime client for the LLM failover
 * configuration panel.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {
  FailoverRuntimeStatus,
  FailoverStrategy,
  FailoverTarget,
  ProviderUpstreamModelsSnapshot,
  PulledUpstreamModel,
  RefusalFallbackSettings,
} from '../types.ts'
import type {} from '../../lib/typert.remote-client.d.ts'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsFormScope, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'

/** Settings namespace registered by `@deepseek-ai/dsh-llm-failover`. */
export const LLM_FAILOVER_NS = 'llm-failover'

/** Preset HTTP status codes shown as toggle chips in the panel. */
export const PRESET_TRIGGER_STATUSES: readonly number[] = [429, 500, 403, 401, 502, 503, 504, 408]

/** Preset provider-neutral failure codes shown as toggle chips in the panel. */
export const PRESET_TRIGGER_CODES: readonly string[] = [
  'RATE_LIMIT',
  'SERVER',
  'AUTH',
  'QUOTA',
  'TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
]

/** Stored shape of the `llm-failover` settings namespace. */
export interface LlmFailoverSettingsRaw {
  enabled?: boolean
  strategy?: FailoverStrategy
  maxTargets?: number
  triggerStatuses?: number[]
  triggerCodes?: string[]
  cooldownMs?: number
  autoPullModels?: boolean
  modelRefreshIntervalMs?: number
  targets?: FailoverTarget[]
  refusalFallback?: Partial<RefusalFallbackSettings>
}

/** One provider option merged from live adapters and the configurable directory. */
export interface ProviderChoice {
  readonly id: string
  readonly name: string
  readonly active: boolean
}

/** Editable refusal-fallback configuration kept in memory until saved. */
export interface RefusalFallbackDraft {
  enabled: boolean
  provider: string
  model: string
  reasoningEffort?: string
  customKeywords: string[]
}

/** Editable form draft stored in memory until explicitly saved. */
export interface FailoverDraft {
  enabled: boolean
  strategy: FailoverStrategy
  maxTargetsText: string
  triggerStatuses: number[]
  triggerCodes: string[]
  cooldownSecondsText: string
  autoPullModels: boolean
  refreshIntervalMinutesText: string
  targets: FailoverTarget[]
  refusalFallback: RefusalFallbackDraft
}

/** Snapshot rendered by {@link LlmFailoverPanel}. */
export interface LlmFailoverPanelState extends SettingsFormShell {
  draft: FailoverDraft
  providers: readonly ProviderChoice[]
  catalogGroups: readonly ModelProviderGroup[]
  runtime: FailoverRuntimeStatus | null
  pullingAll: boolean
  loadError: string | null
  validationError: 'numbers' | 'emptyTarget' | 'emptyRefusalFallback' | null
  conflicted: boolean
  savedNotice: boolean
  customStatusError: boolean
}

/** Actions and hooks injected into the panel slot. */
export interface LlmFailoverPanelFace {
  hooks: {
    failoverPanel: SnapshotStore<LlmFailoverPanelState>
  }
  setEnabled: (enabled: boolean) => void
  setStrategy: (strategy: FailoverStrategy) => void
  setMaxTargets: (text: string) => void
  setCooldownSeconds: (text: string) => void
  toggleTriggerStatus: (status: number) => void
  addCustomStatus: (text: string) => boolean
  removeCustomStatus: (status: number) => void
  toggleTriggerCode: (code: string) => void
  setAutoPullModels: (enabled: boolean) => void
  setRefreshIntervalMinutes: (text: string) => void
  setRefusalEnabled: (enabled: boolean) => void
  updateRefusalFallback: (patch: Partial<Pick<RefusalFallbackDraft, 'provider' | 'model' | 'reasoningEffort'>>) => void
  addRefusalKeyword: (keyword: string) => boolean
  removeRefusalKeyword: (keyword: string) => void
  addTarget: (presetProvider?: string) => void
  duplicateTargetForNewModel: (targetId: string) => void
  updateTarget: (targetId: string, patch: Partial<FailoverTarget>) => void
  removeTarget: (targetId: string) => void
  moveTarget: (targetId: string, direction: 'up' | 'down') => void
  pullProviderModels: (provider: string, force?: boolean) => void
  pullAllModels: () => void
  resetHealth: (targetId?: string) => void
  resetStats: () => void
  refresh: () => void
  save: () => void
  discard: () => void
}

function makeTargetId(): string {
  return randomUUID().slice(0, 8)
}

function defaultRefusalFallbackFrom(raw: Partial<RefusalFallbackSettings> | undefined): RefusalFallbackDraft {
  const reasoningEffort = raw?.reasoningEffort
  return {
    enabled: raw?.enabled ?? false,
    provider: raw?.provider ?? '',
    model: raw?.model ?? '',
    ...reasoningEffort !== undefined && reasoningEffort.length > 0 ? { reasoningEffort } : {},
    customKeywords: raw?.customKeywords ? [...raw.customKeywords] : [],
  }
}

function defaultDraftFrom(value: LlmFailoverSettingsRaw | undefined): FailoverDraft {
  return {
    enabled: value?.enabled ?? true,
    strategy: value?.strategy === 'round-robin' ? 'round-robin' : 'failover',
    maxTargetsText: String(value?.maxTargets ?? 3),
    triggerStatuses: value?.triggerStatuses ? [...value.triggerStatuses] : [429, 500, 403, 502, 503, 504],
    triggerCodes: value?.triggerCodes ? [...value.triggerCodes] : [...PRESET_TRIGGER_CODES],
    cooldownSecondsText: String(Math.round((value?.cooldownMs ?? 60_000) / 1000)),
    autoPullModels: value?.autoPullModels ?? true,
    refreshIntervalMinutesText: String(Math.round((value?.modelRefreshIntervalMs ?? 300_000) / 60_000)),
    targets: (value?.targets ?? []).map(target => ({
      id: target.id,
      provider: target.provider,
      model: target.model,
      enabled: target.enabled,
      ...target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
      ...target.label === undefined ? {} : { label: target.label },
    })),
    refusalFallback: defaultRefusalFallbackFrom(value?.refusalFallback),
  }
}

function parseIntInRange(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined
  return num
}

function validateDraft(draft: FailoverDraft): {
  error: 'numbers' | 'emptyTarget' | 'emptyRefusalFallback' | null
  maxTargets?: number
  cooldownMs?: number
  modelRefreshIntervalMs?: number
} {
  const maxTargets = parseIntInRange(draft.maxTargetsText, 1, 50)
  const cooldownSec = parseIntInRange(draft.cooldownSecondsText, 0, 3600)
  const refreshMin = parseIntInRange(draft.refreshIntervalMinutesText, 0, 1440)
  if (maxTargets === undefined || cooldownSec === undefined || refreshMin === undefined) {
    return { error: 'numbers' }
  }
  for (const target of draft.targets) {
    if (target.provider.trim().length === 0 || target.model.trim().length === 0) {
      return { error: 'emptyTarget' }
    }
  }
  if (
    draft.refusalFallback.enabled
    && (draft.refusalFallback.provider.trim().length === 0 || draft.refusalFallback.model.trim().length === 0)
  ) {
    return { error: 'emptyRefusalFallback' }
  }
  return {
    error: null,
    maxTargets,
    cooldownMs: cooldownSec * 1000,
    modelRefreshIntervalMs: refreshMin * 60_000,
  }
}

function sameDraft(left: FailoverDraft, right: FailoverDraft): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Coordinates the `llm-failover` settings form draft with live provider
 * metadata, upstream model pulling, and failover runtime health.
 */
export class LlmFailoverPanelController {
  private draft: FailoverDraft | undefined
  private draftRevision: number | undefined
  private providers: ProviderChoice[] = []
  private catalogGroups: readonly ModelProviderGroup[] = []
  private runtime: FailoverRuntimeStatus | null = null
  private pullingAll = false
  private loadError: string | null = null
  private saving = false
  private failed = false
  private conflicted = false
  private savedNotice = false
  private customStatusError = false
  private disposed = false
  private loadGeneration = 0
  private initializedLoad = false
  private readonly store: SnapshotStore<LlmFailoverPanelState>
  private readonly unsubscribe: () => void

  /**
   * @param scope - bound `llm-failover` configuration form.
   * @param ctx - browser plugin context providing Remote namespaces.
   */
  constructor(
    private readonly scope: SettingsFormScope<LlmFailoverSettingsRaw>,
    private readonly ctx: ClientContext,
  ) {
    this.store = createSnapshotStore(this.projection())
    this.unsubscribe = scope.subscribe(() => {
      const snapshot = this.scope.getSnapshot()
      if (!this.saving && this.draft !== undefined && snapshot.revision !== this.draftRevision) {
        if (sameDraft(this.draft, defaultDraftFrom(snapshot.value))) {
          this.clearDraft()
        } else {
          this.conflicted = true
        }
      }
      if (!this.initializedLoad && snapshot.status === 'ready') {
        this.initializedLoad = true
        void this.load()
      }
      this.publish()
    })
    if (scope.getSnapshot().status === 'ready') {
      this.initializedLoad = true
      void this.load()
    }
  }

  /** Stop observing settings and ignore late asynchronous settlements. */
  dispose(): void {
    this.disposed = true
    this.loadGeneration += 1
    this.unsubscribe()
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  /**
   * Build the injected slot face bound to React components.
   * @returns snapshot store and panel action callbacks.
   */
  inject(): LlmFailoverPanelFace {
    return {
      hooks: { failoverPanel: this.store },
      setEnabled: (enabled) => { this.mutateDraft((draft) => { draft.enabled = enabled }) },
      setStrategy: (strategy) => { this.mutateDraft((draft) => { draft.strategy = strategy }) },
      setMaxTargets: (text) => { this.mutateDraft((draft) => { draft.maxTargetsText = text }) },
      setCooldownSeconds: (text) => { this.mutateDraft((draft) => { draft.cooldownSecondsText = text }) },
      toggleTriggerStatus: (status) => {
        this.mutateDraft((draft) => {
          const exists = draft.triggerStatuses.includes(status)
          draft.triggerStatuses = exists
            ? draft.triggerStatuses.filter(item => item !== status)
            : [...draft.triggerStatuses, status].sort((a, b) => a - b)
        })
      },
      addCustomStatus: text => this.addCustomStatus(text),
      removeCustomStatus: (status) => {
        this.mutateDraft((draft) => {
          draft.triggerStatuses = draft.triggerStatuses.filter(item => item !== status)
        })
      },
      toggleTriggerCode: (code) => {
        this.mutateDraft((draft) => {
          const exists = draft.triggerCodes.includes(code)
          draft.triggerCodes = exists
            ? draft.triggerCodes.filter(item => item !== code)
            : [...draft.triggerCodes, code]
        })
      },
      setAutoPullModels: (enabled) => { this.mutateDraft((draft) => { draft.autoPullModels = enabled }) },
      setRefreshIntervalMinutes: (text) => { this.mutateDraft((draft) => { draft.refreshIntervalMinutesText = text }) },
      setRefusalEnabled: (enabled) => { this.mutateDraft((draft) => { draft.refusalFallback.enabled = enabled }) },
      updateRefusalFallback: (patch) => { this.updateRefusalFallback(patch) },
      addRefusalKeyword: keyword => this.addRefusalKeyword(keyword),
      removeRefusalKeyword: (keyword) => {
        this.mutateDraft((draft) => {
          draft.refusalFallback.customKeywords = draft.refusalFallback.customKeywords.filter(item => item !== keyword)
        })
      },
      addTarget: (presetProvider) => { this.addTarget(presetProvider) },
      duplicateTargetForNewModel: (targetId) => { this.duplicateTargetForNewModel(targetId) },
      updateTarget: (targetId, patch) => { this.updateTarget(targetId, patch) },
      removeTarget: (targetId) => {
        this.mutateDraft((draft) => {
          draft.targets = draft.targets.filter(item => item.id !== targetId)
        })
      },
      moveTarget: (targetId, direction) => { this.moveTarget(targetId, direction) },
      pullProviderModels: (provider, force = true) => { void this.pullProviderModels(provider, force) },
      pullAllModels: () => { void this.pullAllModels() },
      resetHealth: (targetId) => { void this.resetHealth(targetId) },
      resetStats: () => { void this.resetStats() },
      refresh: () => { void this.load() },
      save: () => { void this.save() },
      discard: () => { this.discard() },
    }
  }

  /** Reload provider directory, catalog, and runtime status snapshot. */
  async load(): Promise<void> {
    if (this.isDisposed()) return
    const generation = ++this.loadGeneration
    const [registeredRes, directoryRes, catalogRes, statusRes] = await Promise.all([
      this.ctx.remote.llm.listProviders(),
      this.ctx.remote.llm.listConfigurableProviders(),
      this.ctx.remote.models.catalog(),
      this.ctx.remote.llmFailover.getStatus(),
    ])
    if (this.isDisposed() || generation !== this.loadGeneration) return

    const providerMap = new Map<string, ProviderChoice>()
    if (registeredRes.ok) {
      for (const item of registeredRes.value) {
        providerMap.set(item.id, { id: item.id, name: item.name, active: true })
      }
    }
    if (directoryRes.ok) {
      for (const item of directoryRes.value) {
        if (!providerMap.has(item.provider)) {
          providerMap.set(item.provider, { id: item.provider, name: item.displayName, active: false })
        }
      }
    }
    this.providers = [...providerMap.values()]
    if (catalogRes.ok) this.catalogGroups = catalogRes.value.groups
    if (statusRes.ok) {
      this.runtime = statusRes.value
      this.loadError = null
    } else {
      this.loadError = statusRes.error.message
    }
    this.publish()

    // Automatically pull missing upstream catalogs on panel open when auto-pull is enabled.
    const activeDraft = this.effectiveDraft()
    if (statusRes.ok && activeDraft.autoPullModels) {
      const cache = statusRes.value.upstreamCache
      const needed = new Set<string>()
      for (const provider of this.providers) {
        if (provider.active && cache[provider.id]?.fetchedAt == null) needed.add(provider.id)
      }
      for (const target of activeDraft.targets) {
        if (target.provider.length > 0 && cache[target.provider]?.fetchedAt == null) {
          needed.add(target.provider)
        }
      }
      if (activeDraft.refusalFallback.provider.length > 0 && cache[activeDraft.refusalFallback.provider]?.fetchedAt == null) {
        needed.add(activeDraft.refusalFallback.provider)
      }
      for (const providerId of needed) {
        void this.pullProviderModels(providerId, false)
      }
    }
  }

  /** Reload only the lightweight runtime status snapshot. */
  async refreshStatus(): Promise<void> {
    if (this.isDisposed()) return
    const res = await this.ctx.remote.llmFailover.getStatus()
    if (this.isDisposed() || !res.ok) return
    this.runtime = res.value
    this.loadError = null
    this.publish()
  }

  /** Reset local connection-bound error state after reconnect and reload. */
  resetConnection(): void {
    this.loadError = null
    void this.load()
  }

  private effectiveDraft(): FailoverDraft {
    return this.draft ?? defaultDraftFrom(this.scope.getSnapshot().value)
  }

  private ensureDraft(): FailoverDraft {
    if (this.draft === undefined) {
      const snapshot = this.scope.getSnapshot()
      this.draft = defaultDraftFrom(snapshot.value)
      this.draftRevision = snapshot.revision
    }
    return this.draft
  }

  private cloneDraft(source: FailoverDraft): FailoverDraft {
    return {
      ...source,
      triggerStatuses: [...source.triggerStatuses],
      triggerCodes: [...source.triggerCodes],
      targets: source.targets.map(target => ({ ...target })),
      refusalFallback: {
        ...source.refusalFallback,
        customKeywords: [...source.refusalFallback.customKeywords],
      },
    }
  }

  private updateRefusalFallback(
    patch: Partial<Pick<RefusalFallbackDraft, 'provider' | 'model' | 'reasoningEffort'>>,
  ): void {
    let providerChangedTo: string | undefined
    this.mutateDraft((draft) => {
      const current = draft.refusalFallback
      if (patch.provider !== undefined && patch.provider !== current.provider) {
        providerChangedTo = patch.provider.trim()
      }
      const rawEffort = patch.reasoningEffort !== undefined ? patch.reasoningEffort : current.reasoningEffort
      draft.refusalFallback = {
        enabled: current.enabled,
        provider: patch.provider ?? current.provider,
        model: patch.model ?? current.model,
        ...rawEffort !== undefined && rawEffort.length > 0 ? { reasoningEffort: rawEffort } : {},
        customKeywords: [...current.customKeywords],
      }
    })
    if (providerChangedTo !== undefined && providerChangedTo.length > 0 && this.effectiveDraft().autoPullModels) {
      void this.pullProviderModels(providerChangedTo, false)
    }
  }

  private addRefusalKeyword(raw: string): boolean {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return false
    this.mutateDraft((draft) => {
      const key = trimmed.toLowerCase()
      const exists = draft.refusalFallback.customKeywords.some(item => item.toLowerCase() === key)
      if (!exists) {
        draft.refusalFallback.customKeywords = [...draft.refusalFallback.customKeywords, trimmed]
      }
    })
    return true
  }

  private mutateDraft(edit: (draft: FailoverDraft) => void): void {
    const snapshot = this.scope.getSnapshot()
    if (this.disposed || snapshot.status !== 'ready' || !snapshot.writable || this.saving) return
    const next = this.cloneDraft(this.ensureDraft())
    edit(next)
    this.draft = next
    this.failed = false
    this.savedNotice = false
    this.customStatusError = false
    this.publish()
  }

  private addCustomStatus(text: string): boolean {
    const status = parseIntInRange(text, 400, 599)
    if (status === undefined) {
      this.customStatusError = true
      this.publish()
      return false
    }
    this.customStatusError = false
    this.mutateDraft((draft) => {
      if (!draft.triggerStatuses.includes(status)) {
        draft.triggerStatuses = [...draft.triggerStatuses, status].sort((a, b) => a - b)
      }
    })
    return true
  }

  private addTarget(presetProvider?: string): void {
    const fallbackProvider = presetProvider
      ?? this.providers.find(provider => provider.active)?.id
      ?? this.providers[0]?.id
      ?? ''
    this.mutateDraft((draft) => {
      draft.targets = [
        ...draft.targets,
        {
          id: makeTargetId(),
          provider: fallbackProvider,
          model: '',
          enabled: true,
        },
      ]
    })
    if (fallbackProvider.length > 0 && this.effectiveDraft().autoPullModels) {
      void this.pullProviderModels(fallbackProvider, false)
    }
  }

  private duplicateTargetForNewModel(targetId: string): void {
    const existing = this.effectiveDraft().targets.find(item => item.id === targetId)
    if (existing === undefined) return
    this.mutateDraft((draft) => {
      const idx = draft.targets.findIndex(item => item.id === targetId)
      const created: FailoverTarget = {
        id: makeTargetId(),
        provider: existing.provider,
        model: '',
        enabled: true,
      }
      const next = [...draft.targets]
      next.splice(idx + 1, 0, created)
      draft.targets = next
    })
    if (existing.provider.length > 0 && this.effectiveDraft().autoPullModels) {
      void this.pullProviderModels(existing.provider, false)
    }
  }

  private updateTarget(targetId: string, patch: Partial<FailoverTarget>): void {
    let providerChangedTo: string | undefined
    this.mutateDraft((draft) => {
      draft.targets = draft.targets.map((target) => {
        if (target.id !== targetId) return target
        if (patch.provider !== undefined && patch.provider !== target.provider) {
          providerChangedTo = patch.provider.trim()
        }
        const rawEffort = patch.reasoningEffort !== undefined ? patch.reasoningEffort : target.reasoningEffort
        const rawLabel = patch.label !== undefined ? patch.label : target.label
        const merged: FailoverTarget = {
          id: target.id,
          provider: patch.provider ?? target.provider,
          model: patch.model ?? target.model,
          enabled: patch.enabled ?? target.enabled,
          ...(rawEffort !== undefined && rawEffort.length > 0 ? { reasoningEffort: rawEffort } : {}),
          ...(rawLabel !== undefined && rawLabel.length > 0 ? { label: rawLabel } : {}),
        }
        return merged
      })
    })
    if (providerChangedTo !== undefined && providerChangedTo.length > 0 && this.effectiveDraft().autoPullModels) {
      void this.pullProviderModels(providerChangedTo, false)
    }
  }

  private moveTarget(targetId: string, direction: 'up' | 'down'): void {
    this.mutateDraft((draft) => {
      const index = draft.targets.findIndex(item => item.id === targetId)
      if (index < 0) return
      const nextIndex = direction === 'up' ? index - 1 : index + 1
      if (nextIndex < 0 || nextIndex >= draft.targets.length) return
      const next = [...draft.targets]
      const [moved] = next.splice(index, 1)
      if (moved === undefined) return
      next.splice(nextIndex, 0, moved)
      draft.targets = next
    })
  }

  /**
   * Pull upstream models for one provider and update local runtime cache.
   * @param provider - provider route id to pull.
   * @param force - bypass cached upstream results when true.
   */
  async pullProviderModels(provider: string, force = true): Promise<void> {
    const trimmed = provider.trim()
    if (trimmed.length === 0 || this.isDisposed()) return
    const res = await this.ctx.remote.llmFailover.pullUpstreamModels(trimmed, force)
    if (this.isDisposed() || !res.ok) return
    this.mergeUpstreamSnapshot(res.value)
  }

  /** Pull upstream models across all registered and target-referenced providers. */
  async pullAllModels(): Promise<void> {
    if (this.isDisposed() || this.pullingAll) return
    this.pullingAll = true
    this.publish()
    try {
      const res = await this.ctx.remote.llmFailover.pullAllUpstreamModels()
      if (this.isDisposed()) return
      if (res.ok && this.runtime !== null) {
        this.runtime = { ...this.runtime, upstreamCache: res.value }
      } else if (res.ok) {
        await this.refreshStatus()
      }
    } finally {
      this.pullingAll = false
      this.publish()
    }
  }

  /**
   * Clear cooldowns for one slot id or all routes.
   * @param targetId - optional configured slot id; omission resets all routes.
   */
  async resetHealth(targetId?: string): Promise<void> {
    if (this.isDisposed()) return
    const res = await this.ctx.remote.llmFailover.resetHealth(targetId)
    if (this.isDisposed() || !res.ok) return
    this.runtime = res.value
    this.publish()
  }

  /** Clear cumulative usage, rotation, error-reason, and refusal statistics. */
  async resetStats(): Promise<void> {
    if (this.isDisposed()) return
    const res = await this.ctx.remote.llmFailover.resetStats()
    if (this.isDisposed() || !res.ok) return
    this.runtime = res.value
    this.publish()
  }

  private mergeUpstreamSnapshot(snapshot: ProviderUpstreamModelsSnapshot): void {
    if (this.runtime === null) {
      void this.refreshStatus()
      return
    }
    this.runtime = {
      ...this.runtime,
      upstreamCache: {
        ...this.runtime.upstreamCache,
        [snapshot.provider]: snapshot,
      },
    }
    this.publish()
  }

  private findUpstreamModel(provider: string, modelId: string): PulledUpstreamModel | undefined {
    return this.runtime?.upstreamCache[provider]?.models.find(item => item.id === modelId)
  }

  private clearDraft(): void {
    this.draft = undefined
    this.draftRevision = undefined
    this.failed = false
    this.conflicted = false
    this.customStatusError = false
  }

  private discard(): void {
    if (this.saving) return
    this.clearDraft()
    this.savedNotice = false
    this.publish()
  }

  private async save(): Promise<void> {
    const snapshot = this.scope.getSnapshot()
    if (this.isDisposed() || snapshot.status !== 'ready' || !snapshot.writable || this.saving) return
    const draft = this.effectiveDraft()
    const check = validateDraft(draft)
    if (check.error !== null || check.maxTargets === undefined
      || check.cooldownMs === undefined || check.modelRefreshIntervalMs === undefined) {
      this.publish()
      return
    }
    const revision = this.draftRevision ?? snapshot.revision
    this.saving = true
    this.failed = false
    this.savedNotice = false
    this.publish()
    try {
      // Adopt selected upstream models missing from explicit provider lists (for example custom pi-ai routes).
      const uniquePairs = new Map<string, { provider: string; model: string }>()
      for (const target of draft.targets) {
        const provider = target.provider.trim()
        const model = target.model.trim()
        if (provider.length > 0 && model.length > 0) {
          uniquePairs.set(`${provider}\0${model}`, { provider, model })
        }
      }
      const refusalProvider = draft.refusalFallback.provider.trim()
      const refusalModel = draft.refusalFallback.model.trim()
      if (refusalProvider.length > 0 && refusalModel.length > 0) {
        uniquePairs.set(`${refusalProvider}\0${refusalModel}`, { provider: refusalProvider, model: refusalModel })
      }
      for (const { provider, model } of uniquePairs.values()) {
        const inCatalog = this.catalogGroups.some(group =>
          group.id === provider && group.models.some(item => item.id === model))
        if (!inCatalog) {
          const upstream = this.findUpstreamModel(provider, model)
          if (upstream !== undefined) {
            await this.ctx.remote.llmFailover.adoptUpstreamModel(provider, upstream)
          }
        }
      }

      const cleanTargets = draft.targets.map(target => ({
        id: target.id,
        provider: target.provider.trim(),
        model: target.model.trim(),
        enabled: target.enabled,
        ...target.reasoningEffort !== undefined && target.reasoningEffort.trim().length > 0
          ? { reasoningEffort: target.reasoningEffort.trim() }
          : {},
        ...target.label !== undefined && target.label.trim().length > 0
          ? { label: target.label.trim() }
          : {},
      }))
      const refusalEffort = draft.refusalFallback.reasoningEffort?.trim()
      const cleanRefusalFallback = {
        enabled: draft.refusalFallback.enabled,
        provider: refusalProvider,
        model: refusalModel,
        ...refusalEffort !== undefined && refusalEffort.length > 0
          ? { reasoningEffort: refusalEffort }
          : {},
        customKeywords: draft.refusalFallback.customKeywords.map(item => item.trim()).filter(item => item.length > 0),
      }
      const ok = await this.scope.mutate([
        { op: 'set', path: ['enabled'], value: draft.enabled },
        { op: 'set', path: ['strategy'], value: draft.strategy },
        { op: 'set', path: ['maxTargets'], value: check.maxTargets },
        { op: 'set', path: ['triggerStatuses'], value: draft.triggerStatuses },
        { op: 'set', path: ['triggerCodes'], value: draft.triggerCodes },
        { op: 'set', path: ['cooldownMs'], value: check.cooldownMs },
        { op: 'set', path: ['autoPullModels'], value: draft.autoPullModels },
        { op: 'set', path: ['modelRefreshIntervalMs'], value: check.modelRefreshIntervalMs },
        { op: 'set', path: ['targets'], value: cleanTargets },
        { op: 'set', path: ['refusalFallback'], value: cleanRefusalFallback },
      ], revision)
      if (this.isDisposed()) return
      if (ok) {
        this.clearDraft()
        this.savedNotice = true
        await this.refreshStatus()
      } else {
        this.failed = true
      }
    } finally {
      this.saving = false
      this.publish()
    }
  }

  private projection(): LlmFailoverPanelState {
    const snapshot = this.scope.getSnapshot()
    const base = defaultDraftFrom(snapshot.value)
    const draft = this.draft === undefined ? base : this.cloneDraft(this.draft)
    const validation = validateDraft(draft)
    const dirty = this.draft !== undefined && !sameDraft(this.draft, base)
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.writable,
      dirty,
      invalid: validation.error !== null,
      saving: this.saving,
      failed: this.failed || this.conflicted,
      draft,
      providers: this.providers,
      catalogGroups: this.catalogGroups,
      runtime: this.runtime,
      pullingAll: this.pullingAll,
      loadError: this.loadError,
      validationError: validation.error,
      conflicted: this.conflicted,
      savedNotice: this.savedNotice,
      customStatusError: this.customStatusError,
    }
  }

  private publish(): void {
    if (!this.disposed) this.store.set(this.projection())
  }
}
