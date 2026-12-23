/**
 * Browser half of the LLM failover settings panel. Registers into both the
 * Settings sidebar (`settings.section`, right below Models) and the Plugins
 * page (`plugins.item`) while the Host serves the `llm-failover` namespace.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis';
import { LlmFailoverPanel, LlmFailoverPluginItem, LlmFailoverSettingsSection } from './LlmFailoverPanel.tsx';
import { type LlmFailoverLocaleKey } from './locales.ts';
export { LLM_FAILOVER_NS, LlmFailoverPanelController, PRESET_TRIGGER_CODES, PRESET_TRIGGER_STATUSES } from './controller.ts';
export type { FailoverDraft, LlmFailoverPanelFace, LlmFailoverPanelState, LlmFailoverSettingsRaw, ProviderChoice, } from './controller.ts';
export { LlmFailoverPanel, LlmFailoverPluginItem, LlmFailoverSettingsSection };
export type { LlmFailoverPanelProps, LlmFailoverPluginItemProps, LlmFailoverSettingsSectionProps, } from './LlmFailoverPanel.tsx';
export type { LlmFailoverLocaleKey } from './locales.ts';
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
    interface LocaleNamespaceMap {
        /** LLM failover settings panel copy. */
        'settings.llmFailover': LlmFailoverLocaleKey;
    }
}
/** Dictionary namespace owned by this plugin. */
export declare const NS = "settings.llmFailover";
/** Required Cordis services for the browser half. */
export declare const inject: string[];
/**
 * Mount the LLM failover settings panel while the Host serves `llm-failover`.
 * @param ctx - browser Cordis plugin context.
 */
export declare function apply(ctx: ClientContext): void;
//# sourceMappingURL=index.d.ts.map