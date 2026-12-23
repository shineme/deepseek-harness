/**
 * Configuration panel for multi-LLM / multi-model failover polling, one-shot
 * content-refusal fallback, and automatic upstream model discovery.
 */

import { useCallback, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import clsx from 'clsx'
import type {
  FailoverStrategy,
  FailoverTarget,
  FailoverTargetHealth,
  ProviderUpstreamModelsSnapshot,
  PulledUpstreamModel,
} from '../types.ts'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { Button, Input, SettingsForm, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  PRESET_TRIGGER_CODES,
  PRESET_TRIGGER_STATUSES,
  type LlmFailoverPanelFace,
  type ProviderChoice,
  type RefusalFallbackDraft,
} from './controller.ts'
import { LlmFailoverStatsView } from './LlmFailoverStatsPanel.tsx'
import { formLabels, type LlmFailoverLocaleKey } from './locales.ts'
import css from './LlmFailoverPanel.module.css'

/** Framework-derived props when mounted as a `settings.section` entry. */
export type LlmFailoverSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'settings.llmFailover'>
  & InjectFace<LlmFailoverPanelFace>

/** Framework-derived props when mounted as a `plugins.item` entry. */
export type LlmFailoverPluginItemProps =
  PropsRuntime<'plugins.item'>
  & PropsLocale<'settings.llmFailover'>
  & InjectFace<LlmFailoverPanelFace>

/** Shared panel props independent of slot container. */
export type LlmFailoverPanelProps =
  PropsLocale<'settings.llmFailover'>
  & InjectFace<LlmFailoverPanelFace>

function modelsForProvider(
  provider: string,
  cache: Readonly<Record<string, ProviderUpstreamModelsSnapshot>> | undefined,
  catalogGroups: readonly ModelProviderGroup[],
): PulledUpstreamModel[] {
  const merged = new Map<string, PulledUpstreamModel>()
  const upstream = cache?.[provider]?.models ?? []
  for (const model of upstream) merged.set(model.id, model)
  const catalog = catalogGroups.find(group => group.id === provider)?.models ?? []
  for (const model of catalog) {
    const existing = merged.get(model.id)
    const efforts = model.reasoning?.efforts.map(item => item.id)
    if (existing === undefined) {
      merged.set(model.id, {
        id: model.id,
        name: model.name,
        ...efforts === undefined ? {} : { reasoningEfforts: efforts },
        ...model.reasoning?.defaultEffort === undefined ? {} : { defaultReasoningEffort: model.reasoning.defaultEffort },
      })
    } else if (existing.reasoningEfforts === undefined && efforts !== undefined) {
      merged.set(model.id, {
        ...existing,
        reasoningEfforts: efforts,
        ...model.reasoning?.defaultEffort === undefined ? {} : { defaultReasoningEffort: model.reasoning.defaultEffort },
      })
    }
  }
  return [...merged.values()]
}

function sourceLabel(
  snapshot: ProviderUpstreamModelsSnapshot,
  t: (key: LlmFailoverLocaleKey) => string,
): string {
  if (snapshot.source === 'upstream') return t('sourceUpstream')
  if (snapshot.source === 'catalog') return t('sourceCatalog')
  return t('sourceEmpty')
}

function sourceTone(snapshot: ProviderUpstreamModelsSnapshot): 'success' | 'info' | 'neutral' {
  if (snapshot.source === 'upstream') return 'success'
  if (snapshot.source === 'catalog') return 'info'
  return 'neutral'
}

interface RefusalFallbackSectionProps {
  refusalFallback: RefusalFallbackDraft
  providers: readonly ProviderChoice[]
  providerSnapshot: ProviderUpstreamModelsSnapshot | undefined
  models: readonly PulledUpstreamModel[]
  controlsDisabled: boolean
  t: (key: LlmFailoverLocaleKey) => string
  onToggleEnabled: (enabled: boolean) => void
  onUpdate: (patch: Partial<Pick<RefusalFallbackDraft, 'provider' | 'model' | 'reasoningEffort'>>) => void
  onAddKeyword: (keyword: string) => boolean
  onRemoveKeyword: (keyword: string) => void
  onPullProviderModels: (provider: string, force?: boolean) => void
}

function RefusalFallbackSection(props: RefusalFallbackSectionProps) {
  const {
    refusalFallback,
    providers,
    providerSnapshot,
    models,
    controlsDisabled,
    t,
    onToggleEnabled,
    onUpdate,
    onAddKeyword,
    onRemoveKeyword,
    onPullProviderModels,
  } = props

  const [customProviderMode, setCustomProviderMode] = useState(false)
  const [keywordInput, setKeywordInput] = useState('')

  const knownProvider = providers.some(item => item.id === refusalFallback.provider)
  const useCustomProvider = customProviderMode || (refusalFallback.provider.length > 0 && !knownProvider)
  const selectedModelMeta = models.find(item => item.id === refusalFallback.model)
  const showReasoning = (selectedModelMeta?.reasoningEfforts !== undefined && selectedModelMeta.reasoningEfforts.length > 0)
    || refusalFallback.reasoningEffort !== undefined

  const handleCustomProviderInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onUpdate({ provider: event.target.value })
  }, [onUpdate])

  const handleModelInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onUpdate({ model: event.target.value })
  }, [onUpdate])

  const handlePullModels = useCallback(() => {
    onPullProviderModels(refusalFallback.provider, true)
  }, [onPullProviderModels, refusalFallback.provider])

  const handleKeywordInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setKeywordInput(event.target.value)
  }, [])

  const submitKeyword = useCallback(() => {
    if (onAddKeyword(keywordInput)) {
      setKeywordInput('')
    }
  }, [keywordInput, onAddKeyword])

  const handleKeywordKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submitKeyword()
    }
  }, [submitKeyword])

  return (
    <section className={css.section}>
      <h3 className={css.sectionTitle}>{t('refusalHeading')}</h3>

      <div className={css.row}>
        <div className={css.rowText}>
          <span className={css.label}>{t('refusalEnableLabel')}</span>
          <span className={css.hint}>{t('refusalEnableHint')}</span>
        </div>
        <Switch
          checked={refusalFallback.enabled}
          label={t('refusalEnableLabel')}
          disabled={controlsDisabled}
          onChange={onToggleEnabled}
        />
      </div>

      <span className={css.hint}>{t('refusalModelHint')}</span>

      <div className={css.targetFields}>
        <div className={css.field}>
          <label className={css.label} htmlFor="llm-failover-refusal-provider">
            {t('providerLabel')}
          </label>
          <select
            id="llm-failover-refusal-provider"
            className={css.select}
            value={useCustomProvider ? '__custom__' : refusalFallback.provider}
            disabled={controlsDisabled}
            onChange={(event) => {
              const val = event.target.value
              if (val === '__custom__') {
                setCustomProviderMode(true)
              } else {
                setCustomProviderMode(false)
                onUpdate({ provider: val })
              }
            }}
          >
            <option value="">{t('providerPlaceholder')}</option>
            {providers.map(provider => (
              <option key={provider.id} value={provider.id}>
                {provider.name === provider.id ? provider.id : `${provider.name} (${provider.id})`}
              </option>
            ))}
            <option value="__custom__">{t('customProviderOption')}</option>
          </select>
          {useCustomProvider ? (
            <Input
              aria-label={t('customProviderPlaceholder')}
              placeholder={t('customProviderPlaceholder')}
              value={refusalFallback.provider}
              disabled={controlsDisabled}
              onChange={handleCustomProviderInput}
            />
          ) : null}
        </div>

        <div className={css.field}>
          <label className={css.label} htmlFor="llm-failover-refusal-model">
            {t('modelLabel')}
          </label>
          <div className={css.modelControlRow}>
            <div className={css.modelInputWrap}>
              <Input
                id="llm-failover-refusal-model"
                placeholder={t('modelPlaceholder')}
                value={refusalFallback.model}
                disabled={controlsDisabled}
                onChange={handleModelInput}
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={refusalFallback.provider.trim().length === 0 || providerSnapshot?.fetching === true}
              onClick={handlePullModels}
            >
              {providerSnapshot?.fetching === true ? t('pullingModels') : t('pullModels')}
            </Button>
          </div>
          {models.length > 0 && (
            <select
              aria-label={t('modelSelectPlaceholder')}
              className={css.select}
              value={models.some(item => item.id === refusalFallback.model) ? refusalFallback.model : ''}
              disabled={controlsDisabled}
              onChange={(event) => {
                if (event.target.value.length > 0) {
                  onUpdate({ model: event.target.value })
                }
              }}
            >
              <option value="">{t('modelSelectPlaceholder')}</option>
              {models.map(model => (
                <option key={model.id} value={model.id}>
                  {model.name === model.id ? model.id : `${model.name} (${model.id})`}
                </option>
              ))}
            </select>
          )}
        </div>

        {showReasoning && (
          <div className={css.field}>
            <label className={css.label} htmlFor="llm-failover-refusal-effort">
              {t('reasoningLabel')}
            </label>
            <select
              id="llm-failover-refusal-effort"
              className={css.select}
              value={refusalFallback.reasoningEffort ?? ''}
              disabled={controlsDisabled}
              onChange={(event) => { onUpdate({ reasoningEffort: event.target.value }) }}
            >
              <option value="">{t('reasoningDefault')}</option>
              {[...new Set([
                ...selectedModelMeta?.reasoningEfforts ?? [],
                ...refusalFallback.reasoningEffort === undefined ? [] : [refusalFallback.reasoningEffort],
              ])].map(effort => (
                <option key={effort} value={effort}>{effort}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className={css.field}>
        <span className={css.label}>{t('refusalKeywordsLabel')}</span>
        <span className={css.hint}>{t('refusalKeywordsHint')}</span>
        {refusalFallback.customKeywords.length > 0 && (
          <div className={css.chipGroup}>
            {refusalFallback.customKeywords.map(keyword => (
              <button
                key={keyword}
                type="button"
                disabled={controlsDisabled}
                className={clsx(css.chip, css.chipActive)}
                onClick={() => { onRemoveKeyword(keyword) }}
              >
                {keyword}
                <span className={css.chipRemove} aria-label={t('removeKeyword')}>×</span>
              </button>
            ))}
          </div>
        )}
        <div className={css.customStatusRow}>
          <Input
            aria-label={t('refusalKeywordPlaceholder')}
            placeholder={t('refusalKeywordPlaceholder')}
            value={keywordInput}
            disabled={controlsDisabled}
            onChange={handleKeywordInput}
            onKeyDown={handleKeywordKeyDown}
          />
          <Button variant="outline" size="sm" disabled={controlsDisabled} onClick={submitKeyword}>
            {t('addKeyword')}
          </Button>
        </div>
      </div>
    </section>
  )
}

interface TargetCardProps {
  target: FailoverTarget
  index: number
  total: number
  role: 'active' | 'standby' | 'disabled'
  health: FailoverTargetHealth | undefined
  providerSnapshot: ProviderUpstreamModelsSnapshot | undefined
  models: readonly PulledUpstreamModel[]
  providers: readonly ProviderChoice[]
  customProviderMode: boolean
  controlsDisabled: boolean
  t: (key: LlmFailoverLocaleKey) => string
  onToggleCustomProvider: (targetId: string, enabled: boolean) => void
  onUpdateTarget: (targetId: string, patch: Partial<FailoverTarget>) => void
  onDuplicateTarget: (targetId: string) => void
  onMoveTarget: (targetId: string, direction: 'up' | 'down') => void
  onRemoveTarget: (targetId: string) => void
  onResetHealth: (targetId?: string) => void
  onPullProviderModels: (provider: string, force?: boolean) => void
}

function TargetCard(props: TargetCardProps) {
  const {
    target,
    index,
    total,
    role,
    health,
    providerSnapshot,
    models,
    providers,
    customProviderMode,
    controlsDisabled,
    t,
    onToggleCustomProvider,
    onUpdateTarget,
    onDuplicateTarget,
    onMoveTarget,
    onRemoveTarget,
    onResetHealth,
    onPullProviderModels,
  } = props

  const selectedModelMeta = models.find(item => item.id === target.model)
  const knownProvider = providers.some(item => item.id === target.provider)
  const useCustomProvider = customProviderMode || (target.provider.length > 0 && !knownProvider)
  const remainingSec = health?.cooldownUntil != null
    ? Math.max(0, Math.ceil((health.cooldownUntil - Date.now()) / 1000))
    : 0
  const showReasoning = (selectedModelMeta?.reasoningEfforts !== undefined && selectedModelMeta.reasoningEfforts.length > 0)
    || target.reasoningEffort !== undefined

  const handleToggleEnabled = useCallback((next: boolean) => {
    onUpdateTarget(target.id, { enabled: next })
  }, [onUpdateTarget, target.id])

  const handleDuplicate = useCallback(() => {
    onDuplicateTarget(target.id)
  }, [onDuplicateTarget, target.id])

  const handleMoveUp = useCallback(() => {
    onMoveTarget(target.id, 'up')
  }, [onMoveTarget, target.id])

  const handleMoveDown = useCallback(() => {
    onMoveTarget(target.id, 'down')
  }, [onMoveTarget, target.id])

  const handleResetTargetHealth = useCallback(() => {
    onResetHealth(target.id)
  }, [onResetHealth, target.id])

  const handleRemove = useCallback(() => {
    onRemoveTarget(target.id)
  }, [onRemoveTarget, target.id])

  const handleCustomProviderInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onUpdateTarget(target.id, { provider: event.target.value })
  }, [onUpdateTarget, target.id])

  const handleModelInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onUpdateTarget(target.id, { model: event.target.value })
  }, [onUpdateTarget, target.id])

  const handlePullModels = useCallback(() => {
    onPullProviderModels(target.provider, true)
  }, [onPullProviderModels, target.provider])

  const handleLabelInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onUpdateTarget(target.id, { label: event.target.value })
  }, [onUpdateTarget, target.id])

  return (
    <div className={clsx(css.targetCard, !target.enabled && css.targetCardDisabled)}>
      <div className={css.targetTop}>
        <div className={css.targetBadges}>
          <span className={css.slotIndex}>{`#${String(index + 1)}`}</span>
          {role === 'active' ? <Tag tone="info">{t('slotActive')}</Tag> : null}
          {role === 'standby' ? <Tag tone="neutral">{t('slotStandby')}</Tag> : null}
          {role === 'disabled' ? <Tag tone="quiet">{t('slotDisabled')}</Tag> : null}
          {health !== undefined && !health.healthy && (
            <Tag tone="danger">
              {`${t('healthCooldown')} (${String(remainingSec)}${t('secondsUnit')} ${t('cooldownRemaining')})${
                health.lastStatus === undefined ? '' : ` · ${t('httpLabel')} ${String(health.lastStatus)}`
              }`}
            </Tag>
          )}
          {health !== undefined && health.healthy && health.successCount > 0 && (
            <Tag tone="success">{t('healthHealthy')}</Tag>
          )}
        </div>

        <div className={css.targetActions}>
          <Switch
            checked={target.enabled}
            label={t('targetEnabled')}
            disabled={controlsDisabled}
            onChange={handleToggleEnabled}
          />
          <Button
            variant="ghost"
            size="sm"
            disabled={controlsDisabled}
            onClick={handleDuplicate}
          >
            {t('duplicateSameProvider')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={controlsDisabled || index === 0}
            onClick={handleMoveUp}
          >
            {t('moveUp')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={controlsDisabled || index === total - 1}
            onClick={handleMoveDown}
          >
            {t('moveDown')}
          </Button>
          {health !== undefined && !health.healthy ? (
            <Button
              variant="outline"
              size="sm"
              onClick={handleResetTargetHealth}
            >
              {t('resetTargetHealth')}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            disabled={controlsDisabled}
            onClick={handleRemove}
          >
            {t('removeTarget')}
          </Button>
        </div>
      </div>

      <div className={css.targetFields}>
        <div className={css.field}>
          <label className={css.label} htmlFor={`failover-provider-${target.id}`}>
            {t('providerLabel')}
          </label>
          <select
            id={`failover-provider-${target.id}`}
            className={css.select}
            value={useCustomProvider ? '__custom__' : target.provider}
            disabled={controlsDisabled}
            onChange={(event) => {
              const val = event.target.value
              if (val === '__custom__') {
                onToggleCustomProvider(target.id, true)
              } else {
                onToggleCustomProvider(target.id, false)
                onUpdateTarget(target.id, { provider: val })
              }
            }}
          >
            <option value="">{t('providerPlaceholder')}</option>
            {providers.map(provider => (
              <option key={provider.id} value={provider.id}>
                {provider.name === provider.id ? provider.id : `${provider.name} (${provider.id})`}
              </option>
            ))}
            <option value="__custom__">{t('customProviderOption')}</option>
          </select>
          {useCustomProvider ? (
            <Input
              aria-label={t('customProviderPlaceholder')}
              placeholder={t('customProviderPlaceholder')}
              value={target.provider}
              disabled={controlsDisabled}
              onChange={handleCustomProviderInput}
            />
          ) : null}
        </div>

        <div className={css.field}>
          <label className={css.label} htmlFor={`failover-model-${target.id}`}>
            {t('modelLabel')}
          </label>
          <div className={css.modelControlRow}>
            <div className={css.modelInputWrap}>
              <Input
                id={`failover-model-${target.id}`}
                placeholder={t('modelPlaceholder')}
                value={target.model}
                disabled={controlsDisabled}
                onChange={handleModelInput}
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={target.provider.trim().length === 0 || providerSnapshot?.fetching === true}
              onClick={handlePullModels}
            >
              {providerSnapshot?.fetching === true ? t('pullingModels') : t('pullModels')}
            </Button>
          </div>
          {models.length > 0 && (
            <select
              aria-label={t('modelSelectPlaceholder')}
              className={css.select}
              value={models.some(item => item.id === target.model) ? target.model : ''}
              disabled={controlsDisabled}
              onChange={(event) => {
                if (event.target.value.length > 0) {
                  onUpdateTarget(target.id, { model: event.target.value })
                }
              }}
            >
              <option value="">{t('modelSelectPlaceholder')}</option>
              {models.map(model => (
                <option key={model.id} value={model.id}>
                  {model.name === model.id ? model.id : `${model.name} (${model.id})`}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className={css.field}>
          <label className={css.label} htmlFor={`failover-label-${target.id}`}>
            {t('labelLabel')}
          </label>
          <Input
            id={`failover-label-${target.id}`}
            placeholder={t('labelPlaceholder')}
            value={target.label ?? ''}
            disabled={controlsDisabled}
            onChange={handleLabelInput}
          />
        </div>

        {showReasoning && (
          <div className={css.field}>
            <label className={css.label} htmlFor={`failover-effort-${target.id}`}>
              {t('reasoningLabel')}
            </label>
            <select
              id={`failover-effort-${target.id}`}
              className={css.select}
              value={target.reasoningEffort ?? ''}
              disabled={controlsDisabled}
              onChange={(event) => { onUpdateTarget(target.id, { reasoningEffort: event.target.value }) }}
            >
              <option value="">{t('reasoningDefault')}</option>
              {[...new Set([
                ...selectedModelMeta?.reasoningEfforts ?? [],
                ...target.reasoningEffort === undefined ? [] : [target.reasoningEffort],
              ])].map(effort => (
                <option key={effort} value={effort}>{effort}</option>
              ))}
            </select>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Render the interactive failover polling, refusal fallback, and upstream model discovery panel.
 * @param props - locale reader, state store hook, and panel action callbacks.
 * @returns the complete settings form.
 */
export function LlmFailoverPanel(props: LlmFailoverPanelProps) {
  const {
    t,
    addCustomStatus,
    addTarget,
    resetHealth,
    setCooldownSeconds,
    setMaxTargets,
    setRefreshIntervalMinutes,
  } = props
  const state = props.useFailoverPanel(snapshot => snapshot)
  const { draft, providers, catalogGroups, runtime } = state
  const [activeTab, setActiveTab] = useState<'config' | 'stats'>('config')
  const [customStatus, setCustomStatus] = useState('')
  const [customProviders, setCustomProviders] = useState<Readonly<Record<string, boolean>>>({})

  const controlsDisabled = !state.writable || state.saving
  const enabledCount = draft.targets.filter(item => item.enabled && item.provider.trim().length > 0 && item.model.trim().length > 0).length
  const parsedMax = Number.parseInt(draft.maxTargetsText, 10)
  const maxTargets = Number.isInteger(parsedMax) && parsedMax >= 1 ? parsedMax : 0
  const activeCount = Math.min(enabledCount, maxTargets)
  const totalModelCalls = runtime?.stats.totalModelCalls ?? 0

  const statusChoices = [...new Set([...PRESET_TRIGGER_STATUSES, ...draft.triggerStatuses])].sort((a, b) => a - b)
  const healthById = new Map<string, FailoverTargetHealth>(
    (runtime?.targets ?? []).map(target => [target.id, target]),
  )
  const cacheEntries = Object.values(runtime?.upstreamCache ?? {})

  const showConfigTab = useCallback(() => {
    setActiveTab('config')
  }, [])

  const showStatsTab = useCallback(() => {
    setActiveTab('stats')
    props.refresh()
  }, [props.refresh])

  const submitCustomStatus = useCallback(() => {
    if (addCustomStatus(customStatus)) {
      setCustomStatus('')
    }
  }, [addCustomStatus, customStatus])

  const handleMaxTargetsChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setMaxTargets(event.target.value)
  }, [setMaxTargets])

  const handleCooldownChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setCooldownSeconds(event.target.value)
  }, [setCooldownSeconds])

  const handleCustomStatusChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setCustomStatus(event.target.value)
  }, [])

  const handleCustomStatusKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submitCustomStatus()
    }
  }, [submitCustomStatus])

  const handleRefreshIntervalChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setRefreshIntervalMinutes(event.target.value)
  }, [setRefreshIntervalMinutes])

  const handleAddTarget = useCallback(() => {
    addTarget()
  }, [addTarget])

  const handleResetAllHealth = useCallback(() => {
    resetHealth()
  }, [resetHealth])

  const handleToggleCustomProvider = useCallback((targetId: string, enabled: boolean) => {
    setCustomProviders(prev => ({ ...prev, [targetId]: enabled }))
  }, [])

  let activeOrdinal = 0
  const slotRoles = draft.targets.map((target) => {
    if (!target.enabled) return 'disabled' as const
    if (target.provider.trim().length === 0 || target.model.trim().length === 0) return 'standby' as const
    activeOrdinal += 1
    return activeOrdinal <= maxTargets ? 'active' as const : 'standby' as const
  })

  return (
    <div className={css.root}>
      <header className={css.header}>
        <h2 className={css.title}>{t('title')}</h2>
        <p className={css.description}>{t('description')}</p>
      </header>

      <div className={css.tabBar} role="tablist" aria-label={t('title')}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'config'}
          className={clsx(css.tabButton, activeTab === 'config' && css.tabButtonActive)}
          onClick={showConfigTab}
        >
          {t('tabConfig')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'stats'}
          className={clsx(css.tabButton, activeTab === 'stats' && css.tabButtonActive)}
          onClick={showStatsTab}
        >
          <span>{t('tabStats')}</span>
          {totalModelCalls > 0 ? <span className={css.tabBadge}>{String(totalModelCalls)}</span> : null}
        </button>
      </div>

      {activeTab === 'stats' && (
        <LlmFailoverStatsView {...props} />
      )}
      {activeTab === 'config' && (
        <SettingsForm
          flushStart
          labels={formLabels(t)}
          state={state}
          onSave={props.save}
          onDiscard={props.discard}
        >
          {state.conflicted ? <p className={css.errorText} role="alert">{t('conflict')}</p> : null}
          {state.savedNotice ? <p className={css.successText} role="status">{t('savedNotice')}</p> : null}
          {state.validationError === 'numbers' ? <p className={css.errorText} role="alert">{t('validationInvalidNumbers')}</p> : null}
          {state.validationError === 'emptyTarget' ? <p className={css.errorText} role="alert">{t('validationEmptyTarget')}</p> : null}
          {state.validationError === 'emptyRefusalFallback'
            ? <p className={css.errorText} role="alert">{t('validationEmptyRefusalFallback')}</p>
            : null}
          {state.dirty ? (
            <div className={css.actionRow}>
              <Button variant="outline" size="sm" disabled={state.saving} onClick={props.discard}>
                {t('discard')}
              </Button>
            </div>
          ) : null}

          <section className={css.section}>
            <div className={css.sectionHead}>
              <h3 className={css.sectionTitle}>{t('policyHeading')}</h3>
              <Tag tone="info">
                {`${t('activePoolSummary')}: ${String(activeCount)} / ${String(draft.targets.length)}`}
              </Tag>
            </div>

            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.label}>{t('enableLabel')}</span>
                <span className={css.hint}>{t('enableHint')}</span>
              </div>
              <Switch
                checked={draft.enabled}
                label={t('enableLabel')}
                disabled={controlsDisabled}
                onChange={props.setEnabled}
              />
            </div>

            <div className={css.fieldGrid}>
              <div className={css.field}>
                <label className={css.label} htmlFor="llm-failover-strategy">{t('strategyLabel')}</label>
                <select
                  id="llm-failover-strategy"
                  className={css.select}
                  value={draft.strategy}
                  disabled={controlsDisabled}
                  onChange={(event) => { props.setStrategy(event.target.value as FailoverStrategy) }}
                >
                  <option value="failover">{t('strategyFailover')}</option>
                  <option value="round-robin">{t('strategyRoundRobin')}</option>
                </select>
                <span className={css.hint}>{t('strategyHint')}</span>
              </div>

              <div className={css.field}>
                <label className={css.label} htmlFor="llm-failover-max-targets">{t('maxTargetsLabel')}</label>
                <Input
                  id="llm-failover-max-targets"
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  value={draft.maxTargetsText}
                  disabled={controlsDisabled}
                  onChange={handleMaxTargetsChange}
                />
                <span className={css.hint}>{t('maxTargetsHint')}</span>
              </div>

              <div className={css.field}>
                <label className={css.label} htmlFor="llm-failover-cooldown">{t('cooldownLabel')}</label>
                <div className={css.unitRow}>
                  <Input
                    id="llm-failover-cooldown"
                    type="number"
                    min={0}
                    max={3600}
                    step={1}
                    value={draft.cooldownSecondsText}
                    disabled={controlsDisabled}
                    onChange={handleCooldownChange}
                  />
                  <span className={css.unit}>{t('secondsUnit')}</span>
                </div>
                <span className={css.hint}>{t('cooldownHint')}</span>
              </div>
            </div>
          </section>

          <RefusalFallbackSection
            refusalFallback={draft.refusalFallback}
            providers={providers}
            providerSnapshot={runtime?.upstreamCache[draft.refusalFallback.provider]}
            models={modelsForProvider(draft.refusalFallback.provider, runtime?.upstreamCache, catalogGroups)}
            controlsDisabled={controlsDisabled}
            t={t}
            onToggleEnabled={props.setRefusalEnabled}
            onUpdate={props.updateRefusalFallback}
            onAddKeyword={props.addRefusalKeyword}
            onRemoveKeyword={props.removeRefusalKeyword}
            onPullProviderModels={props.pullProviderModels}
          />

          <section className={css.section}>
            <h3 className={css.sectionTitle}>{t('triggersHeading')}</h3>

            <div className={css.field}>
              <span className={css.label}>{t('triggerStatusesLabel')}</span>
              <span className={css.hint}>{t('triggerStatusesHint')}</span>
              <div className={css.chipGroup}>
                {statusChoices.map((status) => {
                  const selected = draft.triggerStatuses.includes(status)
                  const isCustom = !PRESET_TRIGGER_STATUSES.includes(status)
                  return (
                    <button
                      key={status}
                      type="button"
                      aria-pressed={selected}
                      disabled={controlsDisabled}
                      className={clsx(css.chip, selected && css.chipActive)}
                      onClick={() => {
                        if (isCustom && selected) props.removeCustomStatus(status)
                        else props.toggleTriggerStatus(status)
                      }}
                    >
                      {String(status)}
                      {isCustom ? <span className={css.chipRemove} aria-label={t('removeStatus')}>×</span> : null}
                    </button>
                  )
                })}
              </div>
              <div className={css.customStatusRow}>
                <Input
                  aria-label={t('customStatusPlaceholder')}
                  placeholder={t('customStatusPlaceholder')}
                  value={customStatus}
                  disabled={controlsDisabled}
                  onChange={handleCustomStatusChange}
                  onKeyDown={handleCustomStatusKeyDown}
                />
                <Button variant="outline" size="sm" disabled={controlsDisabled} onClick={submitCustomStatus}>
                  {t('addStatus')}
                </Button>
              </div>
              {state.customStatusError ? <p className={css.errorText} role="alert">{t('invalidStatus')}</p> : null}
            </div>

            <div className={css.field}>
              <span className={css.label}>{t('triggerCodesLabel')}</span>
              <span className={css.hint}>{t('triggerCodesHint')}</span>
              <div className={css.chipGroup}>
                {PRESET_TRIGGER_CODES.map((code) => {
                  const selected = draft.triggerCodes.includes(code)
                  return (
                    <button
                      key={code}
                      type="button"
                      aria-pressed={selected}
                      disabled={controlsDisabled}
                      className={clsx(css.chip, selected && css.chipActive)}
                      onClick={() => { props.toggleTriggerCode(code) }}
                    >
                      {code}
                    </button>
                  )
                })}
              </div>
            </div>
          </section>

          <section className={css.section}>
            <div className={css.sectionHead}>
              <h3 className={css.sectionTitle}>{t('upstreamHeading')}</h3>
              <Button
                variant="outline"
                size="sm"
                disabled={state.pullingAll}
                onClick={props.pullAllModels}
              >
                {state.pullingAll ? t('pullingModels') : t('pullAllModels')}
              </Button>
            </div>

            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.label}>{t('autoPullLabel')}</span>
                <span className={css.hint}>{t('autoPullHint')}</span>
              </div>
              <Switch
                checked={draft.autoPullModels}
                label={t('autoPullLabel')}
                disabled={controlsDisabled}
                onChange={props.setAutoPullModels}
              />
            </div>

            <div className={css.field}>
              <label className={css.label} htmlFor="llm-failover-refresh-interval">{t('refreshIntervalLabel')}</label>
              <div className={css.unitRow}>
                <Input
                  id="llm-failover-refresh-interval"
                  type="number"
                  min={0}
                  max={1440}
                  step={1}
                  value={draft.refreshIntervalMinutesText}
                  disabled={controlsDisabled}
                  onChange={handleRefreshIntervalChange}
                />
                <span className={css.unit}>{t('minutesUnit')}</span>
              </div>
              <span className={css.hint}>{t('refreshIntervalHint')}</span>
            </div>

            {cacheEntries.length > 0 ? (
              <div className={css.cacheGrid}>
                {cacheEntries.map(entry => (
                  <div key={entry.provider} className={css.cacheCard}>
                    <div className={css.cacheHeader}>
                      <span className={css.providerName}>{entry.providerName}</span>
                      <Tag tone={sourceTone(entry)}>
                        {entry.fetching ? t('pullingModels') : sourceLabel(entry, t)}
                      </Tag>
                    </div>
                    <span className={css.cacheMeta}>
                      {`${String(entry.models.length)} ${t('modelsCount')} · ${
                        entry.fetchedAt === null ? t('neverPulled') : new Date(entry.fetchedAt).toLocaleTimeString()
                      }`}
                    </span>
                    {entry.error !== undefined ? (
                      <span className={css.cacheError}>{`${t('upstreamError')}: ${entry.error}`}</span>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </section>

          <section className={css.section}>
            <div className={css.sectionHead}>
              <div className={css.rowText}>
                <h3 className={css.sectionTitle}>{t('targetsHeading')}</h3>
                <span className={css.hint}>{t('targetsHint')}</span>
              </div>
              <Button variant="outline" size="sm" disabled={controlsDisabled} onClick={handleAddTarget}>
                {t('addTarget')}
              </Button>
            </div>
            <p className={css.hint}>{t('adoptNotice')}</p>

            {draft.targets.length === 0 ? (
              <p className={css.emptyText}>{t('targetsEmpty')}</p>
            ) : (
              <div className={css.targetList}>
                {draft.targets.map((target, index) => (
                  <TargetCard
                    key={target.id}
                    target={target}
                    index={index}
                    total={draft.targets.length}
                    role={slotRoles[index] ?? 'disabled'}
                    health={healthById.get(target.id)}
                    providerSnapshot={runtime?.upstreamCache[target.provider]}
                    models={modelsForProvider(target.provider, runtime?.upstreamCache, catalogGroups)}
                    providers={providers}
                    customProviderMode={customProviders[target.id] === true}
                    controlsDisabled={controlsDisabled}
                    t={t}
                    onToggleCustomProvider={handleToggleCustomProvider}
                    onUpdateTarget={props.updateTarget}
                    onDuplicateTarget={props.duplicateTargetForNewModel}
                    onMoveTarget={props.moveTarget}
                    onRemoveTarget={props.removeTarget}
                    onResetHealth={props.resetHealth}
                    onPullProviderModels={props.pullProviderModels}
                  />
                ))}
              </div>
            )}
          </section>

          <section className={css.section}>
            <div className={css.sectionHead}>
              <div className={css.rowText}>
                <h3 className={css.sectionTitle}>{t('statusHeading')}</h3>
                <span className={css.hint}>
                  {`${t('cursorLabel')}: ${String(runtime?.activeCursor ?? 0)} · ${t('refusalRecoveriesLabel')}: ${String(runtime?.refusalFallbackCount ?? 0)}`}
                </span>
              </div>
              <div className={css.actionRow}>
                <Button variant="outline" size="sm" onClick={handleResetAllHealth}>
                  {t('resetAllHealth')}
                </Button>
                <Button variant="ghost" size="sm" onClick={props.refresh}>
                  {t('retryLoad')}
                </Button>
              </div>
            </div>

            {state.loadError !== null ? (
              <p className={css.errorText} role="alert">{`${t('loadError')} ${state.loadError}`}</p>
            ) : null}

            <div className={css.field}>
              <span className={css.label}>{t('recentEventsHeading')}</span>
              {runtime === null || runtime.recentEvents.length === 0 ? (
                <p className={css.emptyText}>{t('recentEventsEmpty')}</p>
              ) : (
                <ul className={css.eventsList}>
                  {runtime.recentEvents.map((event, index) => (
                    <li key={`${String(event.timestamp)}-${String(index)}`} className={css.eventRow}>
                      <span className={css.eventRoute}>
                        {`${event.fromProvider}/${event.fromModel} → ${event.toProvider}/${event.toModel}`}
                      </span>
                      <span className={css.eventMeta}>
                        {event.trigger === 'refusal' ? <Tag tone="info">{t('eventRefusal')}</Tag> : null}
                        <Tag tone={event.succeeded ? 'success' : 'danger'}>
                          {event.succeeded ? t('eventSucceeded') : t('eventFailed')}
                        </Tag>
                        {event.status !== undefined ? <Tag tone="warning">{`${t('httpLabel')} ${String(event.status)}`}</Tag> : null}
                        <span>{event.code}</span>
                        <span>{new Date(event.timestamp).toLocaleTimeString()}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </SettingsForm>
      )}
    </div>
  )
}

/**
 * Slot wrapper for the Settings dialog's `settings.section` list.
 * @param props - settings section props with locale and injected failover controller face.
 * @returns the full panel.
 */
export function LlmFailoverSettingsSection(props: LlmFailoverSettingsSectionProps) {
  return <LlmFailoverPanel {...props} />
}

/**
 * Slot wrapper for the Plugins page's `plugins.item` list.
 * @param props - plugins item props with view mode, locale, and injected failover controller face.
 * @returns summary description or the full panel.
 */
export function LlmFailoverPluginItem(props: LlmFailoverPluginItemProps) {
  if (props.view === 'summary') return props.t('description')
  return <LlmFailoverPanel {...props} />
}
