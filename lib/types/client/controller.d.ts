/**
 * Staged settings controller and live runtime client for the LLM failover
 * configuration panel.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type { FailoverRuntimeStatus, FailoverStrategy, FailoverTarget, RefusalFallbackSettings } from '../types.js';
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types';
import { type SnapshotStore } from '@deepseek-ai/dsh-client-store';
import type { SettingsFormScope, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives/client';
/** Settings namespace registered by `@deepseek-ai/dsh-llm-failover`. */
export declare const LLM_FAILOVER_NS = "llm-failover";
/** Preset HTTP status codes shown as toggle chips in the panel. */
export declare const PRESET_TRIGGER_STATUSES: readonly number[];
/** Preset provider-neutral failure codes shown as toggle chips in the panel. */
export declare const PRESET_TRIGGER_CODES: readonly string[];
/** Stored shape of the `llm-failover` settings namespace. */
export interface LlmFailoverSettingsRaw {
    enabled?: boolean;
    strategy?: FailoverStrategy;
    maxTargets?: number;
    triggerStatuses?: number[];
    triggerCodes?: string[];
    cooldownMs?: number;
    autoPullModels?: boolean;
    modelRefreshIntervalMs?: number;
    targets?: FailoverTarget[];
    refusalFallback?: Partial<RefusalFallbackSettings>;
}
/** One provider option merged from live adapters and the configurable directory. */
export interface ProviderChoice {
    readonly id: string;
    readonly name: string;
    readonly active: boolean;
}
/** Editable refusal-fallback configuration kept in memory until saved. */
export interface RefusalFallbackDraft {
    enabled: boolean;
    provider: string;
    model: string;
    reasoningEffort?: string;
    customKeywords: string[];
}
/** Editable form draft stored in memory until explicitly saved. */
export interface FailoverDraft {
    enabled: boolean;
    strategy: FailoverStrategy;
    maxTargetsText: string;
    triggerStatuses: number[];
    triggerCodes: string[];
    cooldownSecondsText: string;
    autoPullModels: boolean;
    refreshIntervalMinutesText: string;
    targets: FailoverTarget[];
    refusalFallback: RefusalFallbackDraft;
}
/** Snapshot rendered by {@link LlmFailoverPanel}. */
export interface LlmFailoverPanelState extends SettingsFormShell {
    draft: FailoverDraft;
    providers: readonly ProviderChoice[];
    catalogGroups: readonly ModelProviderGroup[];
    runtime: FailoverRuntimeStatus | null;
    pullingAll: boolean;
    loadError: string | null;
    validationError: 'numbers' | 'emptyTarget' | 'emptyRefusalFallback' | null;
    conflicted: boolean;
    savedNotice: boolean;
    customStatusError: boolean;
}
/** Actions and hooks injected into the panel slot. */
export interface LlmFailoverPanelFace {
    hooks: {
        failoverPanel: SnapshotStore<LlmFailoverPanelState>;
    };
    setEnabled: (enabled: boolean) => void;
    setStrategy: (strategy: FailoverStrategy) => void;
    setMaxTargets: (text: string) => void;
    setCooldownSeconds: (text: string) => void;
    toggleTriggerStatus: (status: number) => void;
    addCustomStatus: (text: string) => boolean;
    removeCustomStatus: (status: number) => void;
    toggleTriggerCode: (code: string) => void;
    setAutoPullModels: (enabled: boolean) => void;
    setRefreshIntervalMinutes: (text: string) => void;
    setRefusalEnabled: (enabled: boolean) => void;
    updateRefusalFallback: (patch: Partial<Pick<RefusalFallbackDraft, 'provider' | 'model' | 'reasoningEffort'>>) => void;
    addRefusalKeyword: (keyword: string) => boolean;
    removeRefusalKeyword: (keyword: string) => void;
    addTarget: (presetProvider?: string) => void;
    duplicateTargetForNewModel: (targetId: string) => void;
    updateTarget: (targetId: string, patch: Partial<FailoverTarget>) => void;
    removeTarget: (targetId: string) => void;
    moveTarget: (targetId: string, direction: 'up' | 'down') => void;
    pullProviderModels: (provider: string, force?: boolean) => void;
    pullAllModels: () => void;
    resetHealth: (targetId?: string) => void;
    refresh: () => void;
    save: () => void;
    discard: () => void;
}
/**
 * Coordinates the `llm-failover` settings form draft with live provider
 * metadata, upstream model pulling, and failover runtime health.
 */
export declare class LlmFailoverPanelController {
    private readonly scope;
    private readonly ctx;
    private draft;
    private draftRevision;
    private providers;
    private catalogGroups;
    private runtime;
    private pullingAll;
    private loadError;
    private saving;
    private failed;
    private conflicted;
    private savedNotice;
    private customStatusError;
    private disposed;
    private loadGeneration;
    private initializedLoad;
    private readonly store;
    private readonly unsubscribe;
    /**
     * @param scope - bound `llm-failover` configuration form.
     * @param ctx - browser plugin context providing Remote namespaces.
     */
    constructor(scope: SettingsFormScope<LlmFailoverSettingsRaw>, ctx: ClientContext);
    /** Stop observing settings and ignore late asynchronous settlements. */
    dispose(): void;
    private isDisposed;
    /**
     * Build the injected slot face bound to React components.
     * @returns snapshot store and panel action callbacks.
     */
    inject(): LlmFailoverPanelFace;
    /** Reload provider directory, catalog, and runtime status snapshot. */
    load(): Promise<void>;
    /** Reload only the lightweight runtime status snapshot. */
    refreshStatus(): Promise<void>;
    /** Reset local connection-bound error state after reconnect and reload. */
    resetConnection(): void;
    private effectiveDraft;
    private ensureDraft;
    private cloneDraft;
    private updateRefusalFallback;
    private addRefusalKeyword;
    private mutateDraft;
    private addCustomStatus;
    private addTarget;
    private duplicateTargetForNewModel;
    private updateTarget;
    private moveTarget;
    /**
     * Pull upstream models for one provider and update local runtime cache.
     * @param provider - provider route id to pull.
     * @param force - bypass cached upstream results when true.
     */
    pullProviderModels(provider: string, force?: boolean): Promise<void>;
    /** Pull upstream models across all registered and target-referenced providers. */
    pullAllModels(): Promise<void>;
    /**
     * Clear cooldowns for one slot id or all routes.
     * @param targetId - optional configured slot id; omission resets all routes.
     */
    resetHealth(targetId?: string): Promise<void>;
    private mergeUpstreamSnapshot;
    private findUpstreamModel;
    private clearDraft;
    private discard;
    private save;
    private projection;
    private publish;
}
//# sourceMappingURL=controller.d.ts.map