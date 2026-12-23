/**
 * Automatic upstream model discovery across OpenAI-compatible, Anthropic,
 * Gemini, and DeepSeek `/models` endpoints, with adapter catalog enrichment
 * and graceful fallback.
 *
 * @module @deepseek-ai/dsh-llm-failover/upstream-puller
 */
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { attributionHeaders } from '@deepseek-ai/dsh-llm';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_PULL_TIMEOUT_MS = 15_000;
const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_MODEL_LIMIT = 1000;
const GEMINI_MODEL_LIMIT = 1000;
const DEEPSEEK_OFFICIAL_BASE_URL = 'https://api.deepseek.com';
function isPlainRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function getNested(root, path) {
    let current = root;
    for (const segment of path) {
        if (!isPlainRecord(current))
            return undefined;
        current = current[segment];
    }
    return current;
}
function firstString(...values) {
    for (const value of values) {
        if (typeof value === 'string' && value.trim().length > 0)
            return value.trim();
    }
    return undefined;
}
function firstPositiveInt(...values) {
    for (const value of values) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
            return value;
    }
    return undefined;
}
function sanitizeHeaders(raw) {
    if (!isPlainRecord(raw))
        return undefined;
    const out = {};
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'string' && value.length > 0) {
            out[key] = value;
            count += 1;
        }
    }
    return count > 0 ? out : undefined;
}
function inferProtocol(provider, api, baseURL) {
    if (api === 'anthropic-messages')
        return 'anthropic';
    if (api === 'google-generative-ai')
        return 'gemini';
    if (provider === 'deepseek-official' || provider === 'deepseek-account' || api === 'deepseek-messages') {
        return 'deepseek';
    }
    if (baseURL.includes('generativelanguage.googleapis.com'))
        return 'gemini';
    if (baseURL.includes('api.anthropic.com'))
        return 'anthropic';
    return 'openai';
}
/**
 * Construct the upstream model listing URL for a given provider endpoint and protocol.
 * @param baseURL - provider base endpoint URL.
 * @param protocol - inferred listing protocol family.
 * @returns absolute listing URL.
 */
export function buildListingUrl(baseURL, protocol) {
    const base = baseURL.replace(/\/+$/, '');
    if (protocol === 'gemini')
        return `${base}/models?pageSize=${String(GEMINI_MODEL_LIMIT)}`;
    if (protocol === 'anthropic') {
        const root = base.endsWith('/v1') ? base.slice(0, -3) : base;
        return `${root}/v1/models?limit=${String(ANTHROPIC_MODEL_LIMIT)}`;
    }
    if (protocol === 'deepseek') {
        return new URL('/models', new URL(base).origin).href;
    }
    return `${base}/models`;
}
function normalizeModelEntry(rawId, entry, protocol) {
    if (protocol === 'gemini' && Array.isArray(entry.supportedGenerationMethods)) {
        if (!entry.supportedGenerationMethods.includes('generateContent'))
            return undefined;
    }
    const candidateId = rawId ?? firstString(entry.id, entry.name);
    if (candidateId === undefined || candidateId.length === 0)
        return undefined;
    const id = protocol === 'gemini' ? candidateId.replace(/^models\//, '') : candidateId;
    if (id.length === 0)
        return undefined;
    const name = protocol === 'gemini'
        ? firstString(entry.displayName, entry.display_name, id) ?? id
        : firstString(entry.display_name, entry.displayName, entry.name, id) ?? id;
    const contextWindow = firstPositiveInt(entry.contextWindow, entry.context_window, entry.context_length, entry.inputTokenLimit, entry.max_input_tokens, entry.limit?.context);
    const maxTokens = firstPositiveInt(entry.maxOutputTokens, entry.max_output_tokens, entry.maxTokens, entry.max_tokens, entry.outputTokenLimit, entry.limit?.output, entry.top_provider?.max_completion_tokens);
    const inputModalities = Array.isArray(entry.input_modalities)
        ? entry.input_modalities.filter((item) => typeof item === 'string' && item.length > 0)
        : undefined;
    return {
        id,
        name,
        ...contextWindow === undefined ? {} : { contextWindow },
        ...maxTokens === undefined ? {} : { maxTokens },
        ...inputModalities === undefined || inputModalities.length === 0 ? {} : { inputModalities },
    };
}
/**
 * Parse an upstream model listing JSON payload into deduplicated {@link PulledUpstreamModel} entries.
 * Supports `{ data: [...] }`, `{ models: [...] }`, `{ models: { id: ... } }`, and bare arrays.
 * @param body - parsed JSON payload from an upstream `/models` endpoint.
 * @param protocol - listing protocol family.
 * @returns deduplicated model entries in endpoint order.
 */
export function parseUpstreamModelsPayload(body, protocol) {
    const results = [];
    const seen = new Set();
    const push = (model) => {
        if (model === undefined || seen.has(model.id))
            return;
        seen.add(model.id);
        results.push(model);
    };
    let items;
    if (Array.isArray(body)) {
        items = body;
    }
    else if (isPlainRecord(body)) {
        if (Array.isArray(body.data)) {
            items = body.data;
        }
        else if (Array.isArray(body.models)) {
            items = body.models;
        }
        else if (isPlainRecord(body.models)) {
            for (const [key, value] of Object.entries(body.models)) {
                if (isPlainRecord(value)) {
                    push(normalizeModelEntry(key, value, protocol));
                }
            }
            return results;
        }
    }
    if (items === undefined) {
        throw new Error('Upstream model listing response does not contain a recognizable model list');
    }
    for (const item of items) {
        if (isPlainRecord(item)) {
            push(normalizeModelEntry(undefined, item, protocol));
        }
    }
    return results;
}
async function readBoundedText(response, url) {
    const declared = Number(response.headers.get('content-length') ?? Number.NaN);
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
        await response.body?.cancel();
        throw new Error(`${url} responded with more than ${String(MAX_RESPONSE_BYTES)} bytes`);
    }
    if (response.body === null)
        return '';
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            total += value.byteLength;
            if (total > MAX_RESPONSE_BYTES) {
                await reader.cancel();
                throw new Error(`${url} responded with more than ${String(MAX_RESPONSE_BYTES)} bytes`);
            }
            chunks.push(value);
        }
    }
    finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
}
/**
 * Fetches, parses, caches, and merges upstream provider `/models` catalogs.
 */
export class UpstreamModelPuller {
    ctx;
    cache = new Map();
    inFlight = new Map();
    lifetime = new AbortController();
    fetchFn;
    now;
    timeoutMs;
    onUpdate;
    /**
     * @param ctx - Host plugin context carrying `llm` and optional `settings`, `credentials`, and `launchEnvironment`.
     * @param options - transport, clock, timeout, and update notification hooks.
     */
    constructor(ctx, options = {}) {
        this.ctx = ctx;
        this.fetchFn = options.fetch ?? globalThis.fetch;
        this.now = options.now ?? Date.now;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_PULL_TIMEOUT_MS;
        this.onUpdate = options.onUpdate;
    }
    /** Abort all active upstream model requests. */
    dispose() {
        this.lifetime.abort(new Error('llm-failover upstream model puller disposed'));
    }
    /**
     * Return a detached copy of all cached provider model snapshots.
     * @returns snapshot map keyed by provider id.
     */
    getCache() {
        const out = {};
        for (const [provider, snapshot] of this.cache) {
            out[provider] = {
                ...snapshot,
                models: snapshot.models.map(model => ({
                    ...model,
                    ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
                    ...model.reasoningEfforts === undefined ? {} : { reasoningEfforts: [...model.reasoningEfforts] },
                })),
            };
        }
        return out;
    }
    /** List all known providers from live adapters and the configurable directory. */
    knownProviders() {
        const map = new Map();
        for (const info of this.ctx.llm.listProviders()) {
            map.set(info.id, { registered: info });
        }
        for (const entry of this.ctx.llm.listConfigurableProviders()) {
            const existing = map.get(entry.provider);
            if (existing === undefined)
                map.set(entry.provider, { directory: entry });
            else
                existing.directory = entry;
        }
        return map;
    }
    /**
     * Resolve endpoint URL, protocol, headers, and credential for one provider route.
     * Never throws on missing optional services or missing credentials.
     */
    async resolveConnectionFacts(provider, registered, directory) {
        const providerName = registered?.name ?? directory?.displayName ?? provider;
        const settingsService = this.ctx.get('settings');
        let profile;
        if (settingsService !== undefined && directory !== undefined) {
            try {
                const descriptors = settingsService.describe({ redactSecrets: true });
                const ns = descriptors.find(item => item.ns === directory.settingsNs);
                profile = ns === undefined ? undefined : getNested(ns.value, directory.settingsPath);
            }
            catch (_settingsReadError) {
                // Settings read failure degrades to directory defaults and adapter catalog fallback.
                profile = undefined;
            }
        }
        const env = launchEnvironmentOf(this.ctx);
        const configuredBaseURL = firstString(getNested(profile, ['baseURL']));
        let envBaseURL;
        if (directory?.baseURLEnv !== undefined) {
            for (const envName of directory.baseURLEnv) {
                const hit = env.get(envName)?.value;
                if (hit !== undefined && hit.trim().length > 0) {
                    envBaseURL = hit.trim();
                    break;
                }
            }
        }
        const baseURL = configuredBaseURL
            ?? envBaseURL
            ?? directory?.defaultBaseURL
            ?? (provider === 'deepseek-official' ? DEEPSEEK_OFFICIAL_BASE_URL : undefined);
        const api = firstString(getNested(profile, ['api']));
        const headers = sanitizeHeaders(getNested(profile, ['headers']));
        const apiKeyEnv = firstString(getNested(profile, ['apiKeyEnv']))
            ?? (provider === 'deepseek-official' ? 'DEEPSEEK_API_KEY' : undefined);
        const candidateRefs = [];
        if (apiKeyEnv !== undefined)
            candidateRefs.push(apiKeyEnv);
        if (directory?.nativeAuth?.env !== undefined) {
            for (const ref of directory.nativeAuth.env) {
                if (!candidateRefs.includes(ref))
                    candidateRefs.push(ref);
            }
        }
        let apiKey;
        const credentials = this.ctx.get('credentials');
        for (const refName of candidateRefs) {
            let value;
            if (credentials !== undefined) {
                try {
                    value = (await credentials.resolve(credentialRef(refName)))?.value;
                }
                catch (_credentialError) {
                    // A missing or invalid credential reference falls through to the next candidate or catalog fallback.
                    value = undefined;
                }
            }
            if (value === undefined || value.trim().length === 0) {
                value = env.get(refName)?.value;
            }
            if (value !== undefined && value.trim().length > 0) {
                apiKey = value.trim();
                break;
            }
        }
        return {
            provider,
            providerName,
            registered: registered !== undefined,
            ...baseURL === undefined ? {} : { baseURL },
            ...api === undefined ? {} : { api },
            ...apiKey === undefined ? {} : { apiKey },
            ...headers === undefined ? {} : { headers },
            ...directory?.settingsNs === undefined ? {} : { settingsNs: directory.settingsNs },
        };
    }
    /** Load adapter catalog models enriched with resolved reasoning and context metadata. */
    async readCatalogModels(provider, registered) {
        if (!registered)
            return [];
        let listed;
        try {
            listed = await this.ctx.llm.listModels(provider);
        }
        catch (_listError) {
            // Adapter catalog failure is treated as empty so upstream discovery or error reporting still proceeds.
            return [];
        }
        const enriched = await Promise.all(listed.map(async (model) => {
            let info;
            try {
                info = await this.ctx.llm.resolveModelInfo(provider, model.id);
            }
            catch (_resolveError) {
                // Optional metadata enrichment keeps the listed entry intact if exact resolution rejects.
            }
            const contextWindow = info?.context?.contextWindow;
            const maxTokens = info?.defaultMaxTokens;
            const inputModalities = info?.inputModalities ?? model.inputModalities;
            const reasoningEfforts = info?.reasoning?.efforts.map(effort => effort.id);
            const defaultReasoningEffort = info?.reasoning?.defaultEffort;
            return {
                id: model.id,
                name: model.name,
                ...contextWindow === undefined ? {} : { contextWindow },
                ...maxTokens === undefined ? {} : { maxTokens },
                ...inputModalities === undefined ? {} : { inputModalities: [...inputModalities] },
                ...reasoningEfforts === undefined ? {} : { reasoningEfforts },
                ...defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort },
            };
        }));
        return enriched;
    }
    /** Merge upstream models with catalog metadata, keeping upstream ordering first. */
    mergeModels(upstream, catalog) {
        const catalogById = new Map(catalog.map(model => [model.id, model]));
        const merged = [];
        const seen = new Set();
        for (const model of upstream) {
            seen.add(model.id);
            const enriched = catalogById.get(model.id);
            if (enriched === undefined) {
                merged.push(model);
            }
            else {
                const contextWindow = model.contextWindow ?? enriched.contextWindow;
                const maxTokens = model.maxTokens ?? enriched.maxTokens;
                const inputModalities = model.inputModalities ?? enriched.inputModalities;
                const reasoningEfforts = model.reasoningEfforts ?? enriched.reasoningEfforts;
                const defaultReasoningEffort = model.defaultReasoningEffort ?? enriched.defaultReasoningEffort;
                merged.push({
                    id: model.id,
                    name: model.name !== model.id ? model.name : enriched.name,
                    ...contextWindow === undefined ? {} : { contextWindow },
                    ...maxTokens === undefined ? {} : { maxTokens },
                    ...inputModalities === undefined ? {} : { inputModalities: [...inputModalities] },
                    ...reasoningEfforts === undefined ? {} : { reasoningEfforts: [...reasoningEfforts] },
                    ...defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort },
                });
            }
        }
        return merged;
    }
    /**
     * Pull upstream models for one provider, deduplicating concurrent requests.
     * @param provider - provider route id to query.
     * @param options - optional cache bypass flag and cancellation signal.
     * @returns updated provider model snapshot.
     */
    async pullProvider(provider, options = {}) {
        const existing = this.inFlight.get(provider);
        if (existing !== undefined)
            return existing;
        const known = this.knownProviders().get(provider);
        const providerName = known?.registered?.name ?? known?.directory?.displayName ?? provider;
        const cached = this.cache.get(provider);
        if (!options.force && cached !== undefined && cached.source === 'upstream' && cached.fetchedAt !== null) {
            return cached;
        }
        const pendingSnapshot = {
            provider,
            providerName,
            models: cached?.models ?? [],
            source: cached?.source ?? 'empty',
            fetchedAt: cached?.fetchedAt ?? null,
            fetching: true,
            ...cached?.endpointUrl === undefined ? {} : { endpointUrl: cached.endpointUrl },
        };
        this.cache.set(provider, pendingSnapshot);
        this.onUpdate?.();
        const job = this.executePull(provider, known?.registered, known?.directory, options.signal)
            .finally(() => {
            this.inFlight.delete(provider);
        });
        this.inFlight.set(provider, job);
        return job;
    }
    async executePull(provider, registered, directory, callerSignal) {
        const facts = await this.resolveConnectionFacts(provider, registered, directory);
        const catalog = await this.readCatalogModels(provider, facts.registered);
        // Native account routes keep their own authenticated listing cache inside the adapter.
        if (provider === 'deepseek-account') {
            const snapshot = {
                provider,
                providerName: facts.providerName,
                models: catalog,
                source: catalog.length > 0 ? 'upstream' : 'empty',
                fetchedAt: this.now(),
                fetching: false,
            };
            this.cache.set(provider, snapshot);
            this.onUpdate?.();
            return snapshot;
        }
        let endpointUrl;
        let upstreamModels;
        let pullError;
        if (facts.baseURL !== undefined && facts.baseURL.length > 0) {
            const protocol = inferProtocol(provider, facts.api, facts.baseURL);
            try {
                endpointUrl = buildListingUrl(facts.baseURL, protocol);
                const headers = new Headers(facts.headers === undefined ? undefined : Object.entries(facts.headers));
                headers.set('accept', 'application/json');
                for (const [key, value] of Object.entries(attributionHeaders())) {
                    headers.set(key, value);
                }
                if (protocol === 'anthropic') {
                    headers.set('anthropic-version', ANTHROPIC_VERSION);
                    if (facts.apiKey !== undefined)
                        headers.set('x-api-key', facts.apiKey);
                }
                else if (protocol === 'gemini') {
                    if (facts.apiKey !== undefined)
                        headers.set('x-goog-api-key', facts.apiKey);
                }
                else if (protocol === 'deepseek') {
                    if (facts.apiKey !== undefined)
                        headers.set('x-api-key', facts.apiKey);
                }
                else if (facts.apiKey !== undefined) {
                    headers.set('authorization', `Bearer ${facts.apiKey}`);
                }
                const signals = [this.lifetime.signal, AbortSignal.timeout(this.timeoutMs)];
                if (callerSignal !== undefined)
                    signals.push(callerSignal);
                const response = await this.fetchFn(endpointUrl, {
                    method: 'GET',
                    redirect: 'error',
                    headers,
                    signal: AbortSignal.any(signals),
                });
                if (!response.ok) {
                    throw new Error(`HTTP ${String(response.status)} from ${endpointUrl}`);
                }
                const text = await readBoundedText(response, endpointUrl);
                const parsed = JSON.parse(text);
                upstreamModels = parseUpstreamModelsPayload(parsed, protocol);
            }
            catch (error) {
                pullError = error instanceof Error ? error.message : String(error);
            }
        }
        else if (facts.settingsNs !== undefined && !facts.registered) {
            try {
                const discovered = await this.ctx.llm.discoverModels(facts.settingsNs, { provider }, callerSignal);
                upstreamModels = discovered.map(model => ({
                    id: model.id,
                    name: model.name ?? model.id,
                    ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
                    ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
                    ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
                }));
            }
            catch (error) {
                pullError = error instanceof Error ? error.message : String(error);
            }
        }
        else {
            pullError = facts.baseURL === undefined
                ? `No baseURL configured for provider "${provider}"`
                : undefined;
        }
        let source;
        let models;
        if (upstreamModels !== undefined && upstreamModels.length > 0) {
            source = 'upstream';
            models = this.mergeModels(upstreamModels, catalog);
        }
        else if (catalog.length > 0) {
            source = 'catalog';
            models = catalog;
        }
        else {
            source = 'empty';
            models = [];
        }
        const snapshot = {
            provider,
            providerName: facts.providerName,
            models,
            source,
            fetchedAt: this.now(),
            fetching: false,
            ...endpointUrl === undefined ? {} : { endpointUrl },
            ...pullError === undefined ? {} : { error: pullError },
        };
        this.cache.set(provider, snapshot);
        this.onUpdate?.();
        return snapshot;
    }
    /**
     * Pull upstream models for all registered providers and any explicitly requested providers.
     * @param options - optional target provider subset, force flag, and cancellation signal.
     * @returns snapshot map keyed by provider id.
     */
    async pullAll(options = {}) {
        const known = this.knownProviders();
        const targets = new Set();
        if (options.providers !== undefined && options.providers.length > 0) {
            for (const provider of options.providers) {
                if (provider.trim().length > 0)
                    targets.add(provider.trim());
            }
        }
        else {
            for (const [id, entry] of known) {
                if (entry.registered !== undefined)
                    targets.add(id);
            }
        }
        await Promise.allSettled([...targets].map(provider => this.pullProvider(provider, {
            ...options.force === undefined ? {} : { force: options.force },
            ...options.signal === undefined ? {} : { signal: options.signal },
        })));
        return this.getCache();
    }
}
//# sourceMappingURL=upstream-puller.js.map