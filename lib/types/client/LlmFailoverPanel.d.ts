/**
 * Configuration panel for multi-LLM / multi-model failover polling, one-shot
 * content-refusal fallback, and automatic upstream model discovery.
 */
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import { type LlmFailoverPanelFace } from './controller.ts';
/** Framework-derived props when mounted as a `settings.section` entry. */
export type LlmFailoverSettingsSectionProps = PropsRuntime<'settings.section'> & PropsLocale<'settings.llmFailover'> & InjectFace<LlmFailoverPanelFace>;
/** Framework-derived props when mounted as a `plugins.item` entry. */
export type LlmFailoverPluginItemProps = PropsRuntime<'plugins.item'> & PropsLocale<'settings.llmFailover'> & InjectFace<LlmFailoverPanelFace>;
/** Shared panel props independent of slot container. */
export type LlmFailoverPanelProps = PropsLocale<'settings.llmFailover'> & InjectFace<LlmFailoverPanelFace>;
/**
 * Render the interactive failover polling, refusal fallback, and upstream model discovery panel.
 * @param props - locale reader, state store hook, and panel action callbacks.
 * @returns the complete settings form.
 */
export declare function LlmFailoverPanel(props: LlmFailoverPanelProps): import("react").JSX.Element;
/**
 * Slot wrapper for the Settings dialog's `settings.section` list.
 * @param props - settings section props with locale and injected failover controller face.
 * @returns the full panel.
 */
export declare function LlmFailoverSettingsSection(props: LlmFailoverSettingsSectionProps): import("react").JSX.Element;
/**
 * Slot wrapper for the Plugins page's `plugins.item` list.
 * @param props - plugins item props with view mode, locale, and injected failover controller face.
 * @returns summary description or the full panel.
 */
export declare function LlmFailoverPluginItem(props: LlmFailoverPluginItemProps): string | import("react").JSX.Element;
//# sourceMappingURL=LlmFailoverPanel.d.ts.map