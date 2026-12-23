// @vitest-environment jsdom
/** Tests for LlmFailoverPanel rendering and LlmFailoverPanelController actions. */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  LlmFailoverPanel,
  LlmFailoverPanelController,
  type LlmFailoverPanelFace,
  type LlmFailoverPanelProps,
  type LlmFailoverPanelState,
  type LlmFailoverSettingsRaw,
} from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: keyof typeof en) => en[key]

function baseState(overrides: Partial<LlmFailoverPanelState> = {}): LlmFailoverPanelState {
  return {
    available: true,
    writable: true,
    dirty: false,
    invalid: false,
    saving: false,
    failed: false,
    draft: {
      enabled: true,
      strategy: 'failover',
      maxTargetsText: '2',
      triggerStatuses: [429, 500, 403],
      triggerCodes: ['RATE_LIMIT', 'SERVER', 'AUTH'],
      cooldownSecondsText: '60',
      autoPullModels: true,
      refreshIntervalMinutesText: '5',
      targets: [
        { id: 'slot-1', provider: 'openai', model: 'gpt-4o', enabled: true },
        { id: 'slot-2', provider: 'openai', model: 'gpt-4o-mini', enabled: true },
        { id: 'slot-3', provider: 'anthropic', model: 'claude-sonnet', enabled: true },
      ],
      refusalFallback: {
        enabled: true,
        provider: 'anthropic',
        model: 'claude-sonnet',
        customKeywords: ['policy_block'],
      },
    },
    providers: [
      { id: 'openai', name: 'OpenAI', active: true },
      { id: 'anthropic', name: 'Anthropic', active: true },
    ],
    catalogGroups: [],
    runtime: {
      enabled: true,
      strategy: 'failover',
      maxTargets: 2,
      activeCursor: 0,
      refusalFallback: {
        enabled: true,
        provider: 'anthropic',
        model: 'claude-sonnet',
        customKeywords: ['policy_block'],
      },
      refusalFallbackCount: 3,
      targets: [
        {
          id: 'slot-1',
          provider: 'openai',
          model: 'gpt-4o',
          enabled: true,
          activeInPool: true,
          healthy: false,
          cooldownUntil: Date.now() + 30_000,
          consecutiveFailures: 2,
          successCount: 0,
          lastStatus: 429,
          lastErrorAt: Date.now(),
          lastSuccessAt: null,
        },
      ],
      recentEvents: [
        {
          timestamp: Date.now(),
          fromProvider: 'openai',
          fromModel: 'gpt-4o',
          toProvider: 'anthropic',
          toModel: 'claude-sonnet',
          code: 'CONTENT_REFUSED',
          message: 'refused',
          succeeded: true,
          trigger: 'refusal',
        },
      ],
      upstreamCache: {
        openai: {
          provider: 'openai',
          providerName: 'OpenAI',
          models: [
            { id: 'gpt-4o', name: 'GPT-4o' },
            { id: 'gpt-4o-mini', name: 'GPT-4o mini' },
          ],
          source: 'upstream',
          fetchedAt: Date.now(),
          fetching: false,
        },
      },
    },
    pullingAll: false,
    loadError: null,
    validationError: null,
    conflicted: false,
    savedNotice: false,
    customStatusError: false,
    ...overrides,
  }
}

function renderPanel(stateOverrides: Partial<LlmFailoverPanelState> = {}) {
  const store = createSnapshotStore(baseState(stateOverrides))
  const actions: Omit<LlmFailoverPanelFace, 'hooks'> = {
    setEnabled: vi.fn(),
    setStrategy: vi.fn(),
    setMaxTargets: vi.fn(),
    setCooldownSeconds: vi.fn(),
    toggleTriggerStatus: vi.fn(),
    addCustomStatus: vi.fn(() => true),
    removeCustomStatus: vi.fn(),
    toggleTriggerCode: vi.fn(),
    setAutoPullModels: vi.fn(),
    setRefreshIntervalMinutes: vi.fn(),
    setRefusalEnabled: vi.fn(),
    updateRefusalFallback: vi.fn(),
    addRefusalKeyword: vi.fn(() => true),
    removeRefusalKeyword: vi.fn(),
    addTarget: vi.fn(),
    duplicateTargetForNewModel: vi.fn(),
    updateTarget: vi.fn(),
    removeTarget: vi.fn(),
    moveTarget: vi.fn(),
    pullProviderModels: vi.fn(),
    pullAllModels: vi.fn(),
    resetHealth: vi.fn(),
    refresh: vi.fn(),
    save: vi.fn(),
    discard: vi.fn(),
  }
  const props = {
    ...actions,
    t,
    useFailoverPanel: bindSnapshotSelector(store),
  } as LlmFailoverPanelProps
  render(<LlmFailoverPanel {...props} />)
  return { actions, store }
}

describe('LlmFailoverPanel', () => {
  it('displays active/standby counts, cooldown badges, refusal fallback controls, and eventRefusal badge', () => {
    const { actions } = renderPanel({ dirty: true })

    expect(screen.getByText(/Active pool: 2 \/ 3/)).toBeTruthy()
    expect(screen.getByText(/Standby \(over limit\)/)).toBeTruthy()
    expect(screen.getByText(/Cooldown.*HTTP 429/)).toBeTruthy()
    expect(screen.getByText(/Refusal recoveries: 3/)).toBeTruthy()
    expect(screen.getByText('Refusal fallback')).toBeTruthy()
    expect(screen.getByText('policy_block')).toBeTruthy()

    fireEvent.click(screen.getByText('429'))
    expect(actions.toggleTriggerStatus).toHaveBeenCalledWith(429)

    fireEvent.change(screen.getByPlaceholderText('400–599'), { target: { value: '529' } })
    fireEvent.click(screen.getAllByText('Add')[1]!)
    expect(actions.addCustomStatus).toHaveBeenCalledWith('529')

    fireEvent.change(screen.getByPlaceholderText('Enter keyword'), { target: { value: 'custom_block' } })
    fireEvent.click(screen.getAllByText('Add')[0]!)
    expect(actions.addRefusalKeyword).toHaveBeenCalledWith('custom_block')

    fireEvent.click(screen.getByText('Pull all upstream models'))
    expect(actions.pullAllModels).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getAllByText('Add model on same LLM')[0]!)
    expect(actions.duplicateTargetForNewModel).toHaveBeenCalledWith('slot-1')

    fireEvent.click(screen.getByText('Reset cooldown'))
    expect(actions.resetHealth).toHaveBeenCalledWith('slot-1')

    fireEvent.click(screen.getByText('Save'))
    expect(actions.save).toHaveBeenCalledTimes(1)
  })
})

describe('LlmFailoverPanelController', () => {
  it('auto-pulls upstream models, supports same-LLM multi-model additions, refusal fallback validation/keywords, and adopts on save', async () => {
    const mutate = vi.fn(async () => true)
    const scope = {
      getSnapshot: () => ({
        status: 'ready' as const,
        value: {
          enabled: true,
          strategy: 'failover' as const,
          maxTargets: 2,
          triggerStatuses: [429, 500, 403],
          triggerCodes: ['RATE_LIMIT'],
          cooldownMs: 60_000,
          autoPullModels: true,
          modelRefreshIntervalMs: 300_000,
          targets: [],
          refusalFallback: {
            enabled: false,
            provider: '',
            model: '',
            customKeywords: [],
          },
        } satisfies LlmFailoverSettingsRaw,
        base: undefined,
        user: undefined,
        revision: 7,
        writable: true,
      }),
      subscribe: () => () => {},
      mutate,
      set: vi.fn(async () => true),
      unset: vi.fn(async () => true),
    }

    const adoptUpstreamModel = vi.fn(async () => ({ ok: true as const, value: { adopted: true } }))
    const pullUpstreamModels = vi.fn(async (provider: string) => ({
      ok: true as const,
      value: {
        provider,
        providerName: provider,
        models: [
          { id: 'custom-new-model', name: 'Custom New Model' },
          { id: 'safe-fallback-model', name: 'Safe Fallback Model' },
        ],
        source: 'upstream' as const,
        fetchedAt: Date.now(),
        fetching: false,
      },
    }))
    const defaultStatus = {
      enabled: true,
      strategy: 'failover' as const,
      maxTargets: 2,
      activeCursor: 0,
      refusalFallback: {
        enabled: false,
        provider: '',
        model: '',
        customKeywords: [],
      },
      refusalFallbackCount: 0,
      targets: [],
      recentEvents: [],
      upstreamCache: {},
    }
    const mockCtx = {
      remote: {
        llm: {
          listProviders: async () => ({ ok: true as const, value: [{ id: 'custom-gw', name: 'Custom GW' }] }),
          listConfigurableProviders: async () => ({ ok: true as const, value: [] }),
        },
        models: {
          catalog: async () => ({ ok: true as const, value: { groups: [] } }),
        },
        llmFailover: {
          getStatus: async () => ({ ok: true as const, value: defaultStatus }),
          pullUpstreamModels,
          pullAllUpstreamModels: async () => ({ ok: true as const, value: {} }),
          resetHealth: async () => ({ ok: true as const, value: defaultStatus }),
          adoptUpstreamModel,
        },
      },
    }

    const controller = new LlmFailoverPanelController(scope, mockCtx as never)
    await controller.load()
    await Promise.resolve()

    expect(pullUpstreamModels).toHaveBeenCalledWith('custom-gw', false)

    const face = controller.inject()
    face.addTarget('custom-gw')
    const firstId = face.hooks.failoverPanel.getSnapshot().draft.targets[0]!.id
    face.updateTarget(firstId, { model: 'custom-new-model' })
    face.duplicateTargetForNewModel(firstId)
    const secondId = face.hooks.failoverPanel.getSnapshot().draft.targets[1]!.id
    face.updateTarget(secondId, { model: 'custom-second-model' })

    // Enabling refusal fallback without provider/model fails validation.
    face.setRefusalEnabled(true)
    expect(face.hooks.failoverPanel.getSnapshot().validationError).toBe('emptyRefusalFallback')
    expect(face.hooks.failoverPanel.getSnapshot().invalid).toBe(true)

    // Filling provider, model, and custom keyword makes the draft valid and adopts upstream model on save.
    face.updateRefusalFallback({ provider: 'custom-gw', model: 'safe-fallback-model' })
    expect(face.addRefusalKeyword('  custom_policy  ')).toBe(true)
    expect(face.addRefusalKeyword('CUSTOM_POLICY')).toBe(true)
    expect(face.hooks.failoverPanel.getSnapshot().draft.refusalFallback.customKeywords).toEqual(['custom_policy'])
    expect(face.hooks.failoverPanel.getSnapshot().validationError).toBeNull()

    face.save()
    await vi.waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })

    expect(adoptUpstreamModel).toHaveBeenCalledWith('custom-gw', { id: 'custom-new-model', name: 'Custom New Model' })
    expect(adoptUpstreamModel).toHaveBeenCalledWith('custom-gw', { id: 'safe-fallback-model', name: 'Safe Fallback Model' })
    expect(mutate).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          op: 'set',
          path: ['refusalFallback'],
          value: {
            enabled: true,
            provider: 'custom-gw',
            model: 'safe-fallback-model',
            customKeywords: ['custom_policy'],
          },
        },
      ]),
      7,
    )
    controller.dispose()
  })
})
