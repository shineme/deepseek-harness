/**
 * Automatic upstream model discovery across OpenAI-compatible, Anthropic,
 * Gemini, and DeepSeek `/models` endpoints, with adapter catalog enrichment
 * and graceful fallback.
 *
 * @module @deepseek-ai/dsh-llm-failover/upstream-puller
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ProviderUpstreamModelsSnapshot, PulledUpstreamModel } from './types.ts';
/** Injectable transport dependencies used by unit tests. */
export interface UpstreamPullerOptions {
    /** Custom `fetch` implementation; defaults to global `fetch`. */
    readonly fetch?: typeof globalThis.fetch;
    /** Clock callback in epoch milliseconds; defaults to `Date.now`. */
    readonly now?: () => number;
    /** Per-provider request timeout in milliseconds; defaults to 15,000. */
    readonly timeoutMs?: number;
    /** Callback fired whenever any provider snapshot changes. */
    readonly onUpdate?: () => void;
}
type ListingProtocol = 'openai' | 'anthropic' | 'gemini' | 'deepseek';
/**
 * Construct the upstream model listing URL for a given provider endpoint and protocol.
 * @param baseURL - provider base endpoint URL.
 * @param protocol - inferred listing protocol family.
 * @returns absolute listing URL.
 */
export declare function buildListingUrl(baseURL: string, protocol: ListingProtocol): string;
/**
 * Parse an upstream model listing JSON payload into deduplicated {@link PulledUpstreamModel} entries.
 * Supports `{ data: [...] }`, `{ models: [...] }`, `{ models: { id: ... } }`, and bare arrays.
 * @param body - parsed JSON payload from an upstream `/models` endpoint.
 * @param protocol - listing protocol family.
 * @returns deduplicated model entries in endpoint order.
 */
export declare function parseUpstreamModelsPayload(body: unknown, protocol: ListingProtocol): PulledUpstreamModel[];
/**
 * Fetches, parses, caches, and merges upstream provider `/models` catalogs.
 */
export declare class UpstreamModelPuller {
    private readonly ctx;
    private readonly cache;
    private readonly inFlight;
    private readonly lifetime;
    private readonly fetchFn;
    private readonly now;
    private readonly timeoutMs;
    private readonly onUpdate;
    /**
     * @param ctx - Host plugin context carrying `llm` and optional `settings`, `credentials`, and `launchEnvironment`.
     * @param options - transport, clock, timeout, and update notification hooks.
     */
    constructor(ctx: Context, options?: UpstreamPullerOptions);
    /** Abort all active upstream model requests. */
    dispose(): void;
    /**
     * Return a detached copy of all cached provider model snapshots.
     * @returns snapshot map keyed by provider id.
     */
    getCache(): Record<string, ProviderUpstreamModelsSnapshot>;
    /** List all known providers from live adapters and the configurable directory. */
    private knownProviders;
    /**
     * Resolve endpoint URL, protocol, headers, and credential for one provider route.
     * Never throws on missing optional services or missing credentials.
     */
    private resolveConnectionFacts;
    /** Load adapter catalog models enriched with resolved reasoning and context metadata. */
    private readCatalogModels;
    /** Merge upstream models with catalog metadata, keeping upstream ordering first. */
    private mergeModels;
    /**
     * Pull upstream models for one provider, deduplicating concurrent requests.
     * @param provider - provider route id to query.
     * @param options - optional cache bypass flag and cancellation signal.
     * @returns updated provider model snapshot.
     */
    pullProvider(provider: string, options?: {
        readonly force?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<ProviderUpstreamModelsSnapshot>;
    private executePull;
    /**
     * Pull upstream models for all registered providers and any explicitly requested providers.
     * @param options - optional target provider subset, force flag, and cancellation signal.
     * @returns snapshot map keyed by provider id.
     */
    pullAll(options?: {
        readonly providers?: readonly string[];
        readonly force?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<Record<string, ProviderUpstreamModelsSnapshot>>;
}
export {};
//# sourceMappingURL=upstream-puller.d.ts.map