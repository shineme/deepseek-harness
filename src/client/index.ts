/**
 * Standalone browser entry for `dsh-llm-failover`.
 * Mounts its own generated `llmFailover` Remote contribution via
 * `ctx.remote.$mount(...)` so stock DeepSeek Harness installations can load
 * both the Host middleware and the Settings / Plugins UI panel without
 * modifying core packages.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '../../lib/typert.remote-client.d.ts'
import llmFailoverRemote from '../../lib/typert.remote-client.js'
import { LLM_FAILOVER_NS, LlmFailoverPanelController } from './controller.ts'
import {
  LlmFailoverPanel,
  LlmFailoverPluginItem,
  LlmFailoverSettingsSection,
} from './LlmFailoverPanel.tsx'
import {
  FailoverStatsPanelIcon,
  LlmFailoverStatsPage,
  LlmFailoverStatsView,
  STATS_PANEL_ID,
} from './LlmFailoverStatsPanel.tsx'
import { de, en, es, fr, ja, pt, ru, zh, type LlmFailoverLocaleKey } from './locales.ts'

export { LLM_FAILOVER_NS, LlmFailoverPanelController, PRESET_TRIGGER_CODES, PRESET_TRIGGER_STATUSES } from './controller.ts'
export type {
  FailoverDraft,
  LlmFailoverPanelFace,
  LlmFailoverPanelState,
  LlmFailoverSettingsRaw,
  ProviderChoice,
  RefusalFallbackDraft,
} from './controller.ts'
export { LlmFailoverPanel, LlmFailoverPluginItem, LlmFailoverSettingsSection }
export type {
  LlmFailoverPanelProps,
  LlmFailoverPluginItemProps,
  LlmFailoverSettingsSectionProps,
} from './LlmFailoverPanel.tsx'
export { FailoverStatsPanelIcon, LlmFailoverStatsPage, LlmFailoverStatsView, STATS_PANEL_ID }
export type { LlmFailoverStatsPageProps } from './LlmFailoverStatsPanel.tsx'
export type { LlmFailoverLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** LLM failover settings panel copy. */
    'settings.llmFailover': LlmFailoverLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'settings.llmFailover'

/** Required Cordis services for the standalone browser half. */
export const inject = [
  'remote',
  'slots',
  'locale',
  'configForms',
]

const STATUS_POLL_INTERVAL_MS = 10_000

/**
 * Mount the `llmFailover` Remote namespace and register the Settings / Plugins
 * configuration panel plus the sidebar statistics panel while the Host serves `llm-failover`.
 * @param ctx - browser Cordis plugin context.
 * @returns disposer that unmounts the UI before withdrawing the Remote contribution.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(llmFailoverRemote)
  // Use dot-separated `remote.<ns>` keys because DSH 0.3.0-rc.* resolves them
  // natively and DSH 0.4.0+ normalizes `.` to `:` via Cordis patch P19.
  const ui = ctx.inject(
    ['slots', 'locale', 'remote', 'remote.llm', 'remote.models', 'remote.llmFailover', 'configForms'],
    (child) => {
      child.effect(
        () => child.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }),
        'dsh-llm-failover: dictionaries',
      )
      const t = child.locale.bind(NS)
      const controller = new LlmFailoverPanelController(child.configForms.get(LLM_FAILOVER_NS), child)

      child.effect(() => {
        const pollTimer = setInterval(() => {
          void controller.refreshStatus()
        }, STATUS_POLL_INTERVAL_MS)
        const disposers = [
          child.remote.$on('llm/adapters-updated', () => { void controller.load() }),
          child.remote.$on('settings/document-updated', () => { void controller.load() }),
          child.remote.$on('credentials/reference-updated', () => { void controller.load() }),
          child.on('connection/reset', () => { controller.resetConnection() }),
        ]
        return () => {
          clearInterval(pollTimer)
          controller.dispose()
          for (const dispose of disposers) dispose()
        }
      }, 'dsh-llm-failover: invalidations')

      child.effect(
        () => child.configForms.whileServed([LLM_FAILOVER_NS], () => {
          const disposeSettings = child.slots.inject('settings.section', () => child.slots.register({
            name: 'settings.section',
            id: 'llm-failover',
            order: 12,
            label: () => t('nav'),
            locale: NS,
            inject: () => controller.inject(),
          }, LlmFailoverSettingsSection))
          const disposePlugin = child.slots.inject('plugins.item', () => child.slots.register({
            name: 'plugins.item',
            id: 'llm-failover',
            order: 35,
            label: () => t('title'),
            locale: NS,
            inject: () => controller.inject(),
          }, LlmFailoverPluginItem))
          const disposeBundleConfig = child.slots.inject('plugins.bundle.config', () => child.slots.register({
            name: 'plugins.bundle.config',
            key: 'dsh-llm-failover',
            locale: NS,
            inject: () => controller.inject(),
          }, LlmFailoverPluginItem))
          const disposeStatsMain = child.slots.inject('main', () => child.slots.register({
            name: 'main',
            key: STATS_PANEL_ID,
            locale: NS,
            inject: () => controller.inject(),
          }, LlmFailoverStatsPage))
          const disposeStatsNav = child.slots.inject('sidebar.panellist', () => child.slots.register({
            name: 'sidebar.panellist',
            id: STATS_PANEL_ID,
            order: 40,
            label: () => t('statsNav'),
            locale: NS,
          }, FailoverStatsPanelIcon))
          return () => {
            disposeSettings()
            disposePlugin()
            disposeBundleConfig()
            disposeStatsMain()
            disposeStatsNav()
          }
        }),
        'dsh-llm-failover: slots',
      )
    },
  )
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await unmountRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await unmountRemote()
  }
}
