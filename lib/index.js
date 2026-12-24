import { Service } from "@deepseek-ai/cordis";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import { attributionHeaders } from "@deepseek-ai/dsh-llm";
//#region lib/types/config.js
/**
* Schemastery configuration schema, defaults, and snapshot normalization for
* `@deepseek-ai/dsh-llm-failover`.
*
* @module @deepseek-ai/dsh-llm-failover/config
*/
/** Default HTTP status codes that trigger automatic failover polling. */
const DEFAULT_TRIGGER_STATUSES = Object.freeze([
	429,
	500,
	403,
	502,
	503,
	504
]);
/** Default provider-neutral failure codes that trigger automatic failover polling. */
const DEFAULT_TRIGGER_CODES = Object.freeze([
	"RATE_LIMIT",
	"SERVER",
	"AUTH",
	"QUOTA",
	"TIMEOUT",
	"TRANSPORT",
	"EMPTY_RESPONSE"
]);
/** Default maximum number of enabled targets admitted to the polling pool. */
const DEFAULT_MAX_TARGETS = 3;
/** Default cooldown duration in milliseconds after a target fails. */
const DEFAULT_COOLDOWN_MS = 6e4;
/** Default background upstream model refresh interval in milliseconds (5 minutes). */
const DEFAULT_MODEL_REFRESH_INTERVAL_MS = 3e5;
/** Maximum allowed cooldown duration in milliseconds (1 hour). */
const MAX_COOLDOWN_MS = 36e5;
/** Maximum allowed number of active targets in the polling pool. */
const MAX_TARGETS_LIMIT = 50;
const TargetSchema = z.object({
	id: z.string().required(),
	provider: z.string().required(),
	model: z.string().required(),
	reasoningEffort: z.string(),
	label: z.string(),
	enabled: z.boolean().default(true)
});
const RefusalFallbackSchema = z.object({
	enabled: z.boolean().default(false),
	provider: z.string().default(""),
	model: z.string().default(""),
	reasoningEffort: z.string(),
	customKeywords: z.array(z.string()).default([])
});
/** Runtime Schemastery schema for {@link Config}; all top-level fields update live. */
const Config = z.object({
	enabled: z.boolean().default(true).volatile(),
	strategy: z.union([z.const("failover"), z.const("round-robin")]).default("failover").volatile(),
	maxTargets: z.number().step(1).min(1).max(50).default(3).volatile(),
	triggerStatuses: z.array(z.number().step(1).min(400).max(599)).default([...DEFAULT_TRIGGER_STATUSES]).volatile(),
	triggerCodes: z.array(z.string()).default([...DEFAULT_TRIGGER_CODES]).volatile(),
	cooldownMs: z.number().step(1).min(0).max(MAX_COOLDOWN_MS).default(DEFAULT_COOLDOWN_MS).volatile(),
	autoPullModels: z.boolean().default(true).volatile(),
	modelRefreshIntervalMs: z.number().step(1).min(0).max(864e5).default(DEFAULT_MODEL_REFRESH_INTERVAL_MS).volatile(),
	targets: z.array(TargetSchema).default([]).volatile(),
	refusalFallback: RefusalFallbackSchema.default({
		enabled: false,
		provider: "",
		model: "",
		customKeywords: []
	}).volatile()
});
/**
* Normalize one raw target config entry into a detached {@link FailoverTarget}.
* @param raw - raw config entry.
* @returns normalized target omitting empty optional string fields.
*/
function normalizeTarget(raw) {
	const reasoningEffort = raw.reasoningEffort?.trim();
	const label = raw.label?.trim();
	return {
		id: raw.id.trim(),
		provider: raw.provider.trim(),
		model: raw.model.trim(),
		...reasoningEffort !== void 0 && reasoningEffort.length > 0 ? { reasoningEffort } : {},
		...label !== void 0 && label.length > 0 ? { label } : {},
		enabled: raw.enabled ?? true
	};
}
function normalizeRefusalFallback(raw) {
	const reasoningEffort = raw?.reasoningEffort?.trim();
	const keywords = [];
	const seen = /* @__PURE__ */ new Set();
	for (const item of raw?.customKeywords ?? []) {
		const trimmed = item.trim();
		const key = trimmed.toLowerCase();
		if (trimmed.length > 0 && !seen.has(key)) {
			seen.add(key);
			keywords.push(trimmed);
		}
	}
	return {
		enabled: Boolean(raw?.enabled),
		provider: (raw?.provider ?? "").trim(),
		model: (raw?.model ?? "").trim(),
		...reasoningEffort !== void 0 && reasoningEffort.length > 0 ? { reasoningEffort } : {},
		customKeywords: keywords
	};
}
/**
* Read a consistent detached snapshot of all volatile failover config fields.
* @param config - live plugin configuration object.
* @returns normalized settings snapshot valid for a single operation.
*/
function snapshotConfig(config) {
	const rawStatuses = config.triggerStatuses.get();
	const statuses = [];
	const seenStatuses = /* @__PURE__ */ new Set();
	for (const status of rawStatuses) if (Number.isInteger(status) && status >= 400 && status <= 599 && !seenStatuses.has(status)) {
		seenStatuses.add(status);
		statuses.push(status);
	}
	const rawCodes = config.triggerCodes.get();
	const codes = [];
	const seenCodes = /* @__PURE__ */ new Set();
	for (const code of rawCodes) {
		const trimmed = code.trim();
		if (trimmed.length > 0 && !seenCodes.has(trimmed)) {
			seenCodes.add(trimmed);
			codes.push(trimmed);
		}
	}
	const maxTargetsRaw = config.maxTargets.get();
	const maxTargets = Number.isInteger(maxTargetsRaw) ? Math.max(1, Math.min(50, maxTargetsRaw)) : 3;
	const cooldownRaw = config.cooldownMs.get();
	const cooldownMs = Number.isFinite(cooldownRaw) ? Math.max(0, Math.min(MAX_COOLDOWN_MS, Math.trunc(cooldownRaw))) : DEFAULT_COOLDOWN_MS;
	const refreshRaw = config.modelRefreshIntervalMs.get();
	const modelRefreshIntervalMs = Number.isFinite(refreshRaw) ? Math.max(0, Math.min(864e5, Math.trunc(refreshRaw))) : DEFAULT_MODEL_REFRESH_INTERVAL_MS;
	const targets = config.targets.get().map(normalizeTarget);
	const refusalFallback = normalizeRefusalFallback(config.refusalFallback.get());
	return {
		enabled: config.enabled.get(),
		strategy: config.strategy.get() === "round-robin" ? "round-robin" : "failover",
		maxTargets,
		triggerStatuses: statuses,
		triggerCodes: codes,
		cooldownMs,
		autoPullModels: config.autoPullModels.get(),
		modelRefreshIntervalMs,
		targets,
		refusalFallback
	};
}
//#endregion
//#region lib/types/matcher.js
/**
* Failure matching rules deciding whether an upstream LLM error triggers
* failover polling to the next configured target.
*
* @module @deepseek-ai/dsh-llm-failover/matcher
*/
const LEADING_STATUS = /^([45]\d\d)\b/;
const STRUCTURED_STATUS = /\b(?:HTTP|status|code|error)[\s:=(\[]*([45]\d\d)\b/i;
/**
* Extract an HTTP status code from a structured {@link LlmFailure} or its diagnostic message.
* @param failure - normalized terminal failure from an adapter stream.
* @returns HTTP status in `100..599` when identifiable, otherwise `undefined`.
*/
function extractHttpStatus(failure) {
	if (typeof failure.status === "number" && Number.isInteger(failure.status) && failure.status >= 100 && failure.status <= 599) return failure.status;
	const leading = LEADING_STATUS.exec(failure.message)?.[1];
	if (leading !== void 0) return Number(leading);
	const structured = STRUCTURED_STATUS.exec(failure.message)?.[1];
	if (structured !== void 0) return Number(structured);
}
const BUILTIN_REFUSAL_CODE_PATTERN = /^(?:CONTENT_REFUSED|CONTENT_FILTER(?:ED)?|CONTENT_BLOCKED|REQUEST_BLOCKED|SAFETY(?:_BLOCKED)?|MODERATION(?:_BLOCKED)?|PROHIBITED_CONTENT|POLICY_VIOLATION|700)$/i;
const BUILTIN_REFUSAL_PATTERNS = [
	/content\s+exists\s+risk/i,
	/request\s+blocked\b/i,
	/blocked\s+under\b.*(?:usage|content|safety|provider|model)\s+(?:guidelines?|polic(?:y|ies)|rules?)/i,
	/(?:usage|content|safety|acceptable\s+use)\s+guidelines?\b/i,
	/unable\s+to\s+complete\s+this\s+request\s+because\s+it\s+was\s+blocked/i,
	/try\s+a\s+less\s+sensitive\s+prompt/i,
	/content[_\s-](?:filter(?:ing|ed)?|management[_\s-]policy|policy[_\s-]violation|moderation|safety)/i,
	/responsibleaipolicyviolation/i,
	/rejected\s+as\s+a\s+result\s+of\s+our\s+safety\s+system/i,
	/violat(?:es?|ing|ion\s+of)\s+(?:our|the)?\s*(?:model\s+provider'?s\s+)?(?:usage|content|safety|acceptable\s+use)\s+(?:polic(?:y|ies)|guidelines?)/i,
	/output\s+blocked\s+by\s+content\s+filtering/i,
	/refused\s+to\s+answer/i,
	/usage\s+polic(?:y|ies)\s+(?:violation|breach)/i,
	/\b(?:PROHIBITED_CONTENT|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|RECITATION|BLOCKLIST|SPII|HARM_CATEGORY)\b/i,
	/blocked\s+by\s+safety/i,
	/safety[_\s-](?:filter|review|settings|policy|block|guidelines?)/i,
	/finishreason["':\s]+safety\b/i,
	/data_inspection_failed/i,
	/\b(?:inappropriate|sensitive|prohibited|illegal|unsafe)\s+(?:content|input|output|prompt|words?)\b/i,
	/moderation[_\s-]?(?:block|fail|reject|refus)/i,
	/道德审查|内容审查|内容审核|内容安全|安全审查|敏感内容|敏感词|违规内容|内容不合规|触发风控|安全风控|存在安全风险|存在风险|违背.*(?:安全|伦理|道德|政策)/
];
/**
* Decide whether a terminal failure should trigger polling to the next target.
* Aborts and caller cancellations never fail over.
* @param failure - terminal failure facts reported by the attempted route.
* @param settings - current failover settings snapshot.
* @param signal - caller cancellation signal, when present.
* @returns `true` when the failure matches configured statuses or error codes.
*/
function shouldFailover(failure, settings, signal) {
	if (signal?.aborted === true || failure.code === "ABORTED") return false;
	const status = extractHttpStatus(failure);
	if (status !== void 0 && settings.triggerStatuses.includes(status)) return true;
	if (settings.triggerCodes.includes(failure.code)) return true;
	return false;
}
/**
* Check whether one-shot refusal fallback is enabled with a complete provider/model target.
* @param settings - current failover settings snapshot.
* @returns `true` when refusal fallback is enabled and names both provider and model.
*/
function hasRefusalFallback(settings) {
	return settings.refusalFallback.enabled && settings.refusalFallback.provider.length > 0 && settings.refusalFallback.model.length > 0;
}
/**
* Decide whether a terminal failure represents a content-safety, moderation, or morality refusal.
* Aborts and caller cancellations are never classified as refusals.
* @param failure - terminal failure facts reported by the attempted route.
* @param settings - current failover settings snapshot carrying custom refusal keywords.
* @param signal - caller cancellation signal, when present.
* @returns `true` when the failure indicates a moderation refusal.
*/
function isContentRefusal(failure, settings, signal) {
	if (signal?.aborted === true || failure.code === "ABORTED") return false;
	if (BUILTIN_REFUSAL_CODE_PATTERN.test(failure.code)) return true;
	if (extractHttpStatus(failure) === 451) return true;
	const message = failure.message;
	if (BUILTIN_REFUSAL_PATTERNS.some((pattern) => pattern.test(message))) return true;
	if (settings.refusalFallback.customKeywords.length > 0) {
		const haystackMessage = message.toLowerCase();
		const haystackCode = failure.code.toLowerCase();
		for (const rawKeyword of settings.refusalFallback.customKeywords) {
			const keyword = rawKeyword.trim().toLowerCase();
			if (keyword.length > 0 && (haystackMessage.includes(keyword) || haystackCode.includes(keyword))) return true;
		}
	}
	return false;
}
const CONTEXT_OVERFLOW_CODE_PATTERN = /^(?:CONTEXT_WINDOW_EXCEEDED|CONTEXT_LENGTH_EXCEEDED|MODEL_SWITCH_COMPACTION_FAILED)$/i;
const CONTEXT_OVERFLOW_PATTERNS = [
	/maximum\s+context\s+length/i,
	/context[_\s-](?:length|window)[_\s-]exceeded/i,
	/prompt\s+is\s+too\s+long/i,
	/input\s+(?:is\s+too\s+long|exceeds\s+(?:the\s+)?(?:maximum|context))/i,
	/exceeds?\s+(?:the\s+)?(?:maximum\s+)?(?:context|token)\s+(?:length|window|limit)/i,
	/too\s+many\s+tokens/i,
	/compaction\s+still\s+above\s+threshold/i,
	/no\s+safe\s+compaction\s+range/i
];
/**
* Decide whether a failure indicates that the request exceeded the model's
* context window or failed model-switch compaction due to context size.
* @param failure - normalized failure facts from a stream or pre-step hook.
* @param signal - optional caller cancellation signal.
* @returns `true` when the failure is a context-window overflow.
*/
function isContextWindowExceeded(failure, signal) {
	if (signal?.aborted === true || failure.code === "ABORTED") return false;
	if (CONTEXT_OVERFLOW_CODE_PATTERN.test(failure.code)) return true;
	return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(failure.message));
}
//#endregion
//#region lib/types/pool.js
/**
* Runtime target health tracker, cooldown manager, round-robin scheduler, and
* bounded switch-event log for `@deepseek-ai/dsh-llm-failover`.
*
* @module @deepseek-ai/dsh-llm-failover/pool
*/
/** Maximum number of failover switch events retained in memory. */
const MAX_RECENT_EVENTS = 50;
/**
* Build the stable health-tracking key for one exact provider/model/effort route.
* @param provider - provider route id.
* @param model - model id.
* @param reasoningEffort - optional reasoning effort override.
* @returns deterministic composite key.
*/
function targetKeyOf(provider, model, reasoningEffort) {
	return JSON.stringify([
		provider,
		model,
		reasoningEffort ?? ""
	]);
}
/**
* Compute the cooldown duration applied after one failing attempt.
* Honors a positive `providerRetryAfterMs` when larger than the configured cooldown,
* capped at {@link MAX_COOLDOWN_MS}.
* @param configuredMs - configured cooldown duration in milliseconds.
* @param failure - failure facts reported by the upstream route.
* @returns effective cooldown duration in milliseconds.
*/
function effectiveCooldownMs(configuredMs, failure) {
	const retryAfter = failure.providerRetryAfterMs !== void 0 && Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs > 0 ? Math.trunc(failure.providerRetryAfterMs) : 0;
	if (configuredMs <= 0 && retryAfter <= 0) return 0;
	return Math.min(Math.max(configuredMs, retryAfter), MAX_COOLDOWN_MS);
}
/**
* Return the enabled, non-empty targets admitted to the active pool under `maxTargets`.
* @param settings - current failover settings snapshot.
* @returns ordered active target slots.
*/
function activePoolOf(settings) {
	return settings.targets.filter((target) => target.enabled && target.provider.length > 0 && target.model.length > 0).slice(0, settings.maxTargets);
}
/**
* Stateful pool coordinator tracking route cooldowns, round-robin cursor, and
* recent failover switch events.
*/
var FailoverPool = class {
	records = /* @__PURE__ */ new Map();
	recent = [];
	cursor = 0;
	/** Current round-robin cursor index. */
	get activeCursor() {
		return this.cursor;
	}
	/**
	* Step the round-robin cursor back by one slot so the next request returns to
	* the target that triggered a one-shot refusal substitution.
	* @param poolSize - current size of the active polling pool.
	*/
	rewindCursor(poolSize) {
		if (poolSize <= 0) return;
		this.cursor = (this.cursor - 1 + poolSize) % poolSize;
	}
	/**
	* Check whether a route key is currently inside its cooldown window.
	* @param key - composite key from {@link targetKeyOf}.
	* @param now - current epoch milliseconds.
	* @returns `true` while `now < cooldownUntil`.
	*/
	isCoolingDown(key, now) {
		const until = this.records.get(key)?.cooldownUntil ?? null;
		return until !== null && now < until;
	}
	getOrCreate(key) {
		let record = this.records.get(key);
		if (record === void 0) {
			record = {
				cooldownUntil: null,
				consecutiveFailures: 0,
				successCount: 0,
				lastErrorAt: null,
				lastSuccessAt: null
			};
			this.records.set(key, record);
		}
		return record;
	}
	canUseNext(options, provider, model, reasoningEffort) {
		if (options.provider !== provider || options.model !== model) return false;
		if (reasoningEffort !== void 0 && reasoningEffort !== options.reasoningEffort) return false;
		return true;
	}
	/**
	* Build the ordered list of candidates to attempt for one streaming request.
	* Deduplicates candidates by exact `(provider, model, reasoningEffort)`.
	* @param options - incoming streaming request options.
	* @param settings - current failover settings snapshot.
	* @param now - current epoch milliseconds.
	* @returns ordered attempt plan.
	*/
	buildAttemptPlan(options, settings, now) {
		const pool = activePoolOf(settings);
		if (pool.length === 0) return [];
		const poolCandidates = [];
		const seen = /* @__PURE__ */ new Set();
		for (const target of pool) {
			const key = targetKeyOf(target.provider, target.model, target.reasoningEffort);
			if (seen.has(key)) continue;
			seen.add(key);
			poolCandidates.push({
				key,
				provider: target.provider,
				model: target.model,
				...target.reasoningEffort === void 0 ? {} : { reasoningEffort: target.reasoningEffort },
				targetId: target.id,
				useNext: this.canUseNext(options, target.provider, target.model, target.reasoningEffort)
			});
		}
		if (settings.strategy === "round-robin") {
			const start = this.cursor % poolCandidates.length;
			this.cursor = (start + 1) % poolCandidates.length;
			const rotated = [...poolCandidates.slice(start), ...poolCandidates.slice(0, start)];
			const healthy = [];
			const cooling = [];
			for (const candidate of rotated) if (this.isCoolingDown(candidate.key, now)) cooling.push(candidate);
			else healthy.push(candidate);
			return [...healthy, ...cooling];
		}
		const originalKey = targetKeyOf(options.provider, options.model, options.reasoningEffort);
		const bareOriginalKey = targetKeyOf(options.provider, options.model);
		const originalTarget = poolCandidates.find((c) => c.key === originalKey || c.key === bareOriginalKey && c.reasoningEffort === void 0);
		const originalCooldown = originalTarget !== void 0 && this.isCoolingDown(originalTarget.key, now);
		const healthyPool = poolCandidates.filter((c) => !this.isCoolingDown(c.key, now));
		const coolingPool = poolCandidates.filter((c) => this.isCoolingDown(c.key, now));
		const ordered = [];
		const emitted = /* @__PURE__ */ new Set();
		const pushUnique = (candidate) => {
			if (emitted.has(candidate.key)) return;
			emitted.add(candidate.key);
			ordered.push(candidate);
		};
		if (!originalCooldown || healthyPool.length === 0) pushUnique({
			key: originalTarget?.key ?? originalKey,
			provider: options.provider,
			model: options.model,
			...options.reasoningEffort === void 0 ? {} : { reasoningEffort: options.reasoningEffort },
			...originalTarget?.targetId === void 0 ? {} : { targetId: originalTarget.targetId },
			useNext: true
		});
		for (const candidate of healthyPool) pushUnique(candidate);
		for (const candidate of coolingPool) pushUnique(candidate);
		return ordered;
	}
	/**
	* Record one matching upstream failure and place the route in cooldown.
	* @param key - composite route key from {@link targetKeyOf}.
	* @param failure - failure facts from the attempted stream.
	* @param settings - current failover settings snapshot.
	* @param now - current epoch milliseconds.
	*/
	recordFailure(key, failure, settings, now) {
		const record = this.getOrCreate(key);
		const status = extractHttpStatus(failure);
		const cooldownDuration = effectiveCooldownMs(settings.cooldownMs, failure);
		record.consecutiveFailures += 1;
		record.lastErrorAt = now;
		record.lastErrorCode = failure.code;
		record.lastErrorMessage = failure.message;
		if (status !== void 0) record.lastStatus = status;
		else delete record.lastStatus;
		record.cooldownUntil = cooldownDuration > 0 ? now + cooldownDuration : null;
	}
	/**
	* Record one successful completion, clearing consecutive failures and cooldown.
	* @param key - composite route key from {@link targetKeyOf}.
	* @param now - current epoch milliseconds.
	*/
	recordSuccess(key, now) {
		const record = this.getOrCreate(key);
		record.consecutiveFailures = 0;
		record.successCount += 1;
		record.cooldownUntil = null;
		record.lastSuccessAt = now;
	}
	/**
	* Append one switch transition to the bounded recent-event buffer (newest first).
	* @param event - completed transition record.
	*/
	recordSwitch(event) {
		this.recent.unshift(event);
		if (this.recent.length > 50) this.recent.length = 50;
	}
	/**
	* Clear recent transition events without modifying route cooldowns or cursor.
	*/
	clearEvents() {
		this.recent.length = 0;
	}
	/**
	* Clear cooldown and error counters for one target slot id, or all routes when omitted.
	* @param targets - configured target list used to resolve a target id to route keys.
	* @param targetId - optional slot id to reset; omission resets every route and cursor.
	*/
	resetHealth(targets, targetId) {
		if (targetId === void 0 || targetId.length === 0) {
			this.records.clear();
			this.cursor = 0;
			return;
		}
		const target = targets.find((item) => item.id === targetId);
		if (target === void 0) return;
		const key = targetKeyOf(target.provider, target.model, target.reasoningEffort);
		this.records.delete(key);
		if (target.reasoningEffort === void 0) this.records.delete(targetKeyOf(target.provider, target.model));
	}
	/**
	* Produce detached health snapshots for all configured target slots.
	* @param settings - current failover settings snapshot.
	* @param now - current epoch milliseconds.
	* @returns health snapshots preserving configured slot order.
	*/
	snapshotTargets(settings, now) {
		const activeIds = new Set(activePoolOf(settings).map((target) => target.id));
		return settings.targets.map((target) => {
			const key = targetKeyOf(target.provider, target.model, target.reasoningEffort);
			const record = this.records.get(key);
			const cooldownUntil = record?.cooldownUntil !== null && record?.cooldownUntil !== void 0 && now < record.cooldownUntil ? record.cooldownUntil : null;
			return {
				id: target.id,
				provider: target.provider,
				model: target.model,
				...target.label === void 0 ? {} : { label: target.label },
				enabled: target.enabled,
				activeInPool: activeIds.has(target.id),
				healthy: cooldownUntil === null,
				cooldownUntil,
				consecutiveFailures: record?.consecutiveFailures ?? 0,
				successCount: record?.successCount ?? 0,
				...record?.lastStatus === void 0 ? {} : { lastStatus: record.lastStatus },
				...record?.lastErrorCode === void 0 ? {} : { lastErrorCode: record.lastErrorCode },
				...record?.lastErrorMessage === void 0 ? {} : { lastErrorMessage: record.lastErrorMessage },
				lastErrorAt: record?.lastErrorAt ?? null,
				lastSuccessAt: record?.lastSuccessAt ?? null
			};
		});
	}
	/**
	* Return a detached snapshot of recent failover transitions (newest first).
	* @returns copied event list.
	*/
	snapshotEvents() {
		return this.recent.map((event) => ({ ...event }));
	}
};
//#endregion
//#region lib/types/stats.js
/**
* Bounded in-memory statistics collector for failover switches, round-robin
* rotations, per-model invocations, upstream error reasons, and content
* refusal fallback executions.
*
* @module @deepseek-ai/dsh-llm-failover/stats
*/
/** Maximum number of distinct `(provider, model)` entries retained in memory. */
const MAX_MODEL_CALL_STATS = 100;
/** Maximum number of distinct upstream error-reason buckets retained in memory. */
const MAX_ERROR_REASON_STATS = 50;
/** Maximum character length kept for normalized error sample messages. */
const MAX_ERROR_SAMPLE_LENGTH = 160;
function modelKeyOf(provider, model) {
	return JSON.stringify([provider, model]);
}
function normalizeSampleMessage(raw) {
	const collapsed = raw.replace(/\s+/g, " ").trim();
	if (collapsed.length <= 160) return collapsed;
	return `${collapsed.slice(0, 159)}…`;
}
function evictOldest(map, timestampOf) {
	let oldestKey;
	let oldestTime = Number.POSITIVE_INFINITY;
	for (const [key, value] of map) {
		const time = timestampOf(value);
		if (time < oldestTime) {
			oldestTime = time;
			oldestKey = key;
		}
	}
	if (oldestKey !== void 0) map.delete(oldestKey);
}
/**
* Stateful in-memory statistics tracker exposed via `FailoverRuntimeStatus.stats`.
*/
var FailoverStatsTracker = class {
	startedAt;
	totalRequests = 0;
	totalModelCalls = 0;
	totalSuccessCalls = 0;
	totalUpstreamErrors = 0;
	totalFailoverSwitches = 0;
	successfulFailoverSwitches = 0;
	failedFailoverSwitches = 0;
	totalRoundRobinRotations = 0;
	totalRefusalFallbacks = 0;
	successfulRefusalFallbackCount = 0;
	failedRefusalFallbacks = 0;
	models = /* @__PURE__ */ new Map();
	reasons = /* @__PURE__ */ new Map();
	/**
	* @param startedAt - epoch milliseconds when collection starts.
	*/
	constructor(startedAt) {
		this.startedAt = startedAt;
	}
	/** Total successful one-shot refusal fallback invocations since start or reset. */
	get successfulRefusalFallbacks() {
		return this.successfulRefusalFallbackCount;
	}
	getOrCreateModel(provider, model, now) {
		const key = modelKeyOf(provider, model);
		let entry = this.models.get(key);
		if (entry === void 0) {
			if (this.models.size >= 100) evictOldest(this.models, (item) => item.lastCalledAt ?? 0);
			entry = {
				provider,
				model,
				totalCalls: 0,
				successCalls: 0,
				errorCalls: 0,
				refusalCalls: 0,
				abortedCalls: 0,
				failoverInCount: 0,
				refusalFallbackInCount: 0,
				lastCalledAt: now
			};
			this.models.set(key, entry);
		} else if (now !== null) entry.lastCalledAt = now;
		return entry;
	}
	/**
	* Record one logical streaming request entering the middleware.
	* @param roundRobinRotated - whether round-robin selected a route other than the original request route.
	*/
	recordRequest(roundRobinRotated) {
		this.totalRequests += 1;
		if (roundRobinRotated) this.totalRoundRobinRotations += 1;
	}
	/**
	* Record the start of one upstream model stream invocation.
	* @param provider - provider route id.
	* @param model - model id on that provider.
	* @param kind - whether the attempt is a primary request, failover switch, or refusal fallback.
	* @param now - current epoch milliseconds.
	*/
	recordModelCallStart(provider, model, kind, now) {
		const entry = this.getOrCreateModel(provider, model, now);
		entry.totalCalls += 1;
		this.totalModelCalls += 1;
		if (kind === "failover") {
			entry.failoverInCount += 1;
			this.totalFailoverSwitches += 1;
		} else if (kind === "refusal-fallback") {
			entry.refusalFallbackInCount += 1;
			this.totalRefusalFallbacks += 1;
		}
	}
	/**
	* Record the final outcome for one upstream model stream invocation.
	* @param provider - provider route id.
	* @param model - model id on that provider.
	* @param outcome - settled stream outcome.
	*/
	recordModelCallOutcome(provider, model, outcome) {
		const entry = this.getOrCreateModel(provider, model, null);
		if (outcome === "success") {
			entry.successCalls += 1;
			this.totalSuccessCalls += 1;
		} else if (outcome === "error") {
			entry.errorCalls += 1;
			this.totalUpstreamErrors += 1;
		} else if (outcome === "refusal") {
			entry.refusalCalls += 1;
			this.totalUpstreamErrors += 1;
		} else entry.abortedCalls += 1;
	}
	/**
	* Record one upstream error or content refusal in the grouped reason table.
	* @param params - classification, HTTP status, code, diagnostic message, route, and timestamp.
	*/
	recordUpstreamError(params) {
		const statusToken = params.status === void 0 ? "none" : String(params.status);
		const key = `${params.kind}:${statusToken}:${params.code}`;
		const sampleMessage = normalizeSampleMessage(params.message);
		const lastRoute = `${params.provider}/${params.model}`;
		let bucket = this.reasons.get(key);
		if (bucket === void 0) {
			if (this.reasons.size >= 50) evictOldest(this.reasons, (item) => item.lastSeenAt);
			bucket = {
				key,
				kind: params.kind,
				...params.status === void 0 ? {} : { status: params.status },
				code: params.code,
				sampleMessage,
				count: 0,
				lastSeenAt: params.now,
				lastRoute
			};
			this.reasons.set(key, bucket);
		} else {
			bucket.lastSeenAt = params.now;
			bucket.lastRoute = lastRoute;
			if (sampleMessage.length > 0) bucket.sampleMessage = sampleMessage;
		}
		bucket.count += 1;
	}
	/**
	* Record whether a failover-switched attempt succeeded.
	* @param succeeded - `true` when the failover target finished without error or abort.
	*/
	recordFailoverSwitchOutcome(succeeded) {
		if (succeeded) this.successfulFailoverSwitches += 1;
		else this.failedFailoverSwitches += 1;
	}
	/**
	* Record whether a one-shot refusal fallback attempt succeeded.
	* @param succeeded - `true` when the fallback model finished without error or abort.
	*/
	recordRefusalFallbackOutcome(succeeded) {
		if (succeeded) this.successfulRefusalFallbackCount += 1;
		else this.failedRefusalFallbacks += 1;
	}
	/**
	* Clear all counters, model breakdowns, and error-reason buckets.
	* @param now - epoch milliseconds recorded as the new `startedAt`.
	*/
	reset(now) {
		this.startedAt = now;
		this.totalRequests = 0;
		this.totalModelCalls = 0;
		this.totalSuccessCalls = 0;
		this.totalUpstreamErrors = 0;
		this.totalFailoverSwitches = 0;
		this.successfulFailoverSwitches = 0;
		this.failedFailoverSwitches = 0;
		this.totalRoundRobinRotations = 0;
		this.totalRefusalFallbacks = 0;
		this.successfulRefusalFallbackCount = 0;
		this.failedRefusalFallbacks = 0;
		this.models.clear();
		this.reasons.clear();
	}
	/**
	* Produce a detached, sorted statistics snapshot suitable for Remote transport.
	* @returns snapshot of all counters, model call rows, and error-reason buckets.
	*/
	snapshot() {
		const modelCalls = [...this.models.values()].map((entry) => ({ ...entry })).sort((a, b) => {
			if (b.totalCalls !== a.totalCalls) return b.totalCalls - a.totalCalls;
			return (b.lastCalledAt ?? 0) - (a.lastCalledAt ?? 0);
		});
		const errorReasons = [...this.reasons.values()].map((bucket) => ({ ...bucket })).sort((a, b) => {
			if (b.count !== a.count) return b.count - a.count;
			return b.lastSeenAt - a.lastSeenAt;
		});
		return {
			startedAt: this.startedAt,
			totalRequests: this.totalRequests,
			totalModelCalls: this.totalModelCalls,
			totalSuccessCalls: this.totalSuccessCalls,
			totalUpstreamErrors: this.totalUpstreamErrors,
			totalFailoverSwitches: this.totalFailoverSwitches,
			successfulFailoverSwitches: this.successfulFailoverSwitches,
			failedFailoverSwitches: this.failedFailoverSwitches,
			totalRoundRobinRotations: this.totalRoundRobinRotations,
			totalRefusalFallbacks: this.totalRefusalFallbacks,
			successfulRefusalFallbacks: this.successfulRefusalFallbackCount,
			failedRefusalFallbacks: this.failedRefusalFallbacks,
			modelCalls,
			errorReasons
		};
	}
};
//#endregion
//#region lib/types/upstream-puller.js
/**
* Automatic upstream model discovery across OpenAI-compatible, Anthropic,
* Gemini, and DeepSeek `/models` endpoints, with adapter catalog enrichment
* and graceful fallback.
*
* @module @deepseek-ai/dsh-llm-failover/upstream-puller
*/
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_PULL_TIMEOUT_MS = 15e3;
const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_MODEL_LIMIT = 1e3;
const GEMINI_MODEL_LIMIT = 1e3;
const DEEPSEEK_OFFICIAL_BASE_URL = "https://api.deepseek.com";
function isPlainRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function getNested(root, path) {
	let current = root;
	for (const segment of path) {
		if (!isPlainRecord(current)) return void 0;
		current = current[segment];
	}
	return current;
}
function firstString(...values) {
	for (const value of values) if (typeof value === "string" && value.trim().length > 0) return value.trim();
}
function firstPositiveInt(...values) {
	for (const value of values) if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
}
function sanitizeHeaders(raw) {
	if (!isPlainRecord(raw)) return void 0;
	const out = {};
	let count = 0;
	for (const [key, value] of Object.entries(raw)) if (typeof value === "string" && value.length > 0) {
		out[key] = value;
		count += 1;
	}
	return count > 0 ? out : void 0;
}
function inferProtocol(provider, api, baseURL) {
	if (api === "anthropic-messages") return "anthropic";
	if (api === "google-generative-ai") return "gemini";
	if (provider === "deepseek-official" || provider === "deepseek-account" || api === "deepseek-messages") return "deepseek";
	if (baseURL.includes("generativelanguage.googleapis.com")) return "gemini";
	if (baseURL.includes("api.anthropic.com")) return "anthropic";
	return "openai";
}
/**
* Construct the upstream model listing URL for a given provider endpoint and protocol.
* @param baseURL - provider base endpoint URL.
* @param protocol - inferred listing protocol family.
* @returns absolute listing URL.
*/
function buildListingUrl(baseURL, protocol) {
	const base = baseURL.replace(/\/+$/, "");
	if (protocol === "gemini") return `${base}/models?pageSize=${String(GEMINI_MODEL_LIMIT)}`;
	if (protocol === "anthropic") return `${base.endsWith("/v1") ? base.slice(0, -3) : base}/v1/models?limit=${String(ANTHROPIC_MODEL_LIMIT)}`;
	if (protocol === "deepseek") return new URL("/models", new URL(base).origin).href;
	return `${base}/models`;
}
function normalizeModelEntry(rawId, entry, protocol) {
	if (protocol === "gemini" && Array.isArray(entry.supportedGenerationMethods)) {
		if (!entry.supportedGenerationMethods.includes("generateContent")) return void 0;
	}
	const candidateId = rawId ?? firstString(entry.id, entry.name);
	if (candidateId === void 0 || candidateId.length === 0) return void 0;
	const id = protocol === "gemini" ? candidateId.replace(/^models\//, "") : candidateId;
	if (id.length === 0) return void 0;
	const name = protocol === "gemini" ? firstString(entry.displayName, entry.display_name, id) ?? id : firstString(entry.display_name, entry.displayName, entry.name, id) ?? id;
	const contextWindow = firstPositiveInt(entry.contextWindow, entry.context_window, entry.context_length, entry.inputTokenLimit, entry.max_input_tokens, entry.limit?.context);
	const maxTokens = firstPositiveInt(entry.maxOutputTokens, entry.max_output_tokens, entry.maxTokens, entry.max_tokens, entry.outputTokenLimit, entry.limit?.output, entry.top_provider?.max_completion_tokens);
	const inputModalities = Array.isArray(entry.input_modalities) ? entry.input_modalities.filter((item) => typeof item === "string" && item.length > 0) : void 0;
	return {
		id,
		name,
		...contextWindow === void 0 ? {} : { contextWindow },
		...maxTokens === void 0 ? {} : { maxTokens },
		...inputModalities === void 0 || inputModalities.length === 0 ? {} : { inputModalities }
	};
}
/**
* Parse an upstream model listing JSON payload into deduplicated {@link PulledUpstreamModel} entries.
* Supports `{ data: [...] }`, `{ models: [...] }`, `{ models: { id: ... } }`, and bare arrays.
* @param body - parsed JSON payload from an upstream `/models` endpoint.
* @param protocol - listing protocol family.
* @returns deduplicated model entries in endpoint order.
*/
function parseUpstreamModelsPayload(body, protocol) {
	const results = [];
	const seen = /* @__PURE__ */ new Set();
	const push = (model) => {
		if (model === void 0 || seen.has(model.id)) return;
		seen.add(model.id);
		results.push(model);
	};
	let items;
	if (Array.isArray(body)) items = body;
	else if (isPlainRecord(body)) {
		if (Array.isArray(body.data)) items = body.data;
		else if (Array.isArray(body.models)) items = body.models;
		else if (isPlainRecord(body.models)) {
			for (const [key, value] of Object.entries(body.models)) if (isPlainRecord(value)) push(normalizeModelEntry(key, value, protocol));
			return results;
		}
	}
	if (items === void 0) throw new Error("Upstream model listing response does not contain a recognizable model list");
	for (const item of items) if (isPlainRecord(item)) push(normalizeModelEntry(void 0, item, protocol));
	return results;
}
async function readBoundedText(response, url) {
	const declared = Number(response.headers.get("content-length") ?? NaN);
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await response.body?.cancel();
		throw new Error(`${url} responded with more than ${String(MAX_RESPONSE_BYTES)} bytes`);
	}
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const chunks = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_RESPONSE_BYTES) {
				await reader.cancel();
				throw new Error(`${url} responded with more than ${String(MAX_RESPONSE_BYTES)} bytes`);
			}
			chunks.push(value);
		}
	} finally {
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
var UpstreamModelPuller = class {
	ctx;
	cache = /* @__PURE__ */ new Map();
	inFlight = /* @__PURE__ */ new Map();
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
		this.lifetime.abort(/* @__PURE__ */ new Error("llm-failover upstream model puller disposed"));
	}
	/**
	* Return a detached copy of all cached provider model snapshots.
	* @returns snapshot map keyed by provider id.
	*/
	getCache() {
		const out = {};
		for (const [provider, snapshot] of this.cache) out[provider] = {
			...snapshot,
			models: snapshot.models.map((model) => ({
				...model,
				...model.inputModalities === void 0 ? {} : { inputModalities: [...model.inputModalities] },
				...model.reasoningEfforts === void 0 ? {} : { reasoningEfforts: [...model.reasoningEfforts] }
			}))
		};
		return out;
	}
	/** List all known providers from live adapters and the configurable directory. */
	knownProviders() {
		const map = /* @__PURE__ */ new Map();
		for (const info of this.ctx.llm.listProviders()) map.set(info.id, { registered: info });
		for (const entry of this.ctx.llm.listConfigurableProviders()) {
			const existing = map.get(entry.provider);
			if (existing === void 0) map.set(entry.provider, { directory: entry });
			else existing.directory = entry;
		}
		return map;
	}
	/**
	* Resolve endpoint URL, protocol, headers, and credential for one provider route.
	* Never throws on missing optional services or missing credentials.
	*/
	async resolveConnectionFacts(provider, registered, directory) {
		const providerName = registered?.name ?? directory?.displayName ?? provider;
		const settingsService = this.ctx.get("settings");
		let profile;
		if (settingsService !== void 0 && directory !== void 0) try {
			const ns = settingsService.describe({ redactSecrets: true }).find((item) => item.ns === directory.settingsNs);
			profile = ns === void 0 ? void 0 : getNested(ns.value, directory.settingsPath);
		} catch (_settingsReadError) {
			profile = void 0;
		}
		const env = launchEnvironmentOf(this.ctx);
		const configuredBaseURL = firstString(getNested(profile, ["baseURL"]));
		let envBaseURL;
		if (directory?.baseURLEnv !== void 0) for (const envName of directory.baseURLEnv) {
			const hit = env.get(envName)?.value;
			if (hit !== void 0 && hit.trim().length > 0) {
				envBaseURL = hit.trim();
				break;
			}
		}
		const baseURL = configuredBaseURL ?? envBaseURL ?? directory?.defaultBaseURL ?? (provider === "deepseek-official" ? DEEPSEEK_OFFICIAL_BASE_URL : void 0);
		const api = firstString(getNested(profile, ["api"]));
		const headers = sanitizeHeaders(getNested(profile, ["headers"]));
		const apiKeyEnv = firstString(getNested(profile, ["apiKeyEnv"])) ?? (provider === "deepseek-official" ? "DEEPSEEK_API_KEY" : void 0);
		const candidateRefs = [];
		if (apiKeyEnv !== void 0) candidateRefs.push(apiKeyEnv);
		if (directory?.nativeAuth?.env !== void 0) {
			for (const ref of directory.nativeAuth.env) if (!candidateRefs.includes(ref)) candidateRefs.push(ref);
		}
		let apiKey;
		const credentials = this.ctx.get("credentials");
		for (const refName of candidateRefs) {
			let value;
			if (credentials !== void 0) try {
				value = (await credentials.resolve(credentialRef(refName)))?.value;
			} catch (_credentialError) {
				value = void 0;
			}
			if (value === void 0 || value.trim().length === 0) value = env.get(refName)?.value;
			if (value !== void 0 && value.trim().length > 0) {
				apiKey = value.trim();
				break;
			}
		}
		return {
			provider,
			providerName,
			registered: registered !== void 0,
			...baseURL === void 0 ? {} : { baseURL },
			...api === void 0 ? {} : { api },
			...apiKey === void 0 ? {} : { apiKey },
			...headers === void 0 ? {} : { headers },
			...directory?.settingsNs === void 0 ? {} : { settingsNs: directory.settingsNs }
		};
	}
	/** Load adapter catalog models enriched with resolved reasoning and context metadata. */
	async readCatalogModels(provider, registered) {
		if (!registered) return [];
		let listed;
		try {
			listed = await this.ctx.llm.listModels(provider);
		} catch (_listError) {
			return [];
		}
		return await Promise.all(listed.map(async (model) => {
			let info;
			try {
				info = await this.ctx.llm.resolveModelInfo(provider, model.id);
			} catch (_resolveError) {}
			const contextWindow = info?.context?.contextWindow;
			const maxTokens = info?.defaultMaxTokens;
			const inputModalities = info?.inputModalities ?? model.inputModalities;
			const reasoningEfforts = info?.reasoning?.efforts.map((effort) => effort.id);
			const defaultReasoningEffort = info?.reasoning?.defaultEffort;
			return {
				id: model.id,
				name: model.name,
				...contextWindow === void 0 ? {} : { contextWindow },
				...maxTokens === void 0 ? {} : { maxTokens },
				...inputModalities === void 0 ? {} : { inputModalities: [...inputModalities] },
				...reasoningEfforts === void 0 ? {} : { reasoningEfforts },
				...defaultReasoningEffort === void 0 ? {} : { defaultReasoningEffort }
			};
		}));
	}
	/** Merge upstream models with catalog metadata, keeping upstream ordering first. */
	mergeModels(upstream, catalog) {
		const catalogById = new Map(catalog.map((model) => [model.id, model]));
		const merged = [];
		const seen = /* @__PURE__ */ new Set();
		for (const model of upstream) {
			seen.add(model.id);
			const enriched = catalogById.get(model.id);
			if (enriched === void 0) merged.push(model);
			else {
				const contextWindow = model.contextWindow ?? enriched.contextWindow;
				const maxTokens = model.maxTokens ?? enriched.maxTokens;
				const inputModalities = model.inputModalities ?? enriched.inputModalities;
				const reasoningEfforts = model.reasoningEfforts ?? enriched.reasoningEfforts;
				const defaultReasoningEffort = model.defaultReasoningEffort ?? enriched.defaultReasoningEffort;
				merged.push({
					id: model.id,
					name: model.name !== model.id ? model.name : enriched.name,
					...contextWindow === void 0 ? {} : { contextWindow },
					...maxTokens === void 0 ? {} : { maxTokens },
					...inputModalities === void 0 ? {} : { inputModalities: [...inputModalities] },
					...reasoningEfforts === void 0 ? {} : { reasoningEfforts: [...reasoningEfforts] },
					...defaultReasoningEffort === void 0 ? {} : { defaultReasoningEffort }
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
		if (existing !== void 0) return existing;
		const known = this.knownProviders().get(provider);
		const providerName = known?.registered?.name ?? known?.directory?.displayName ?? provider;
		const cached = this.cache.get(provider);
		if (!options.force && cached !== void 0 && cached.source === "upstream" && cached.fetchedAt !== null) return cached;
		const pendingSnapshot = {
			provider,
			providerName,
			models: cached?.models ?? [],
			source: cached?.source ?? "empty",
			fetchedAt: cached?.fetchedAt ?? null,
			fetching: true,
			...cached?.endpointUrl === void 0 ? {} : { endpointUrl: cached.endpointUrl }
		};
		this.cache.set(provider, pendingSnapshot);
		this.onUpdate?.();
		const job = this.executePull(provider, known?.registered, known?.directory, options.signal).finally(() => {
			this.inFlight.delete(provider);
		});
		this.inFlight.set(provider, job);
		return job;
	}
	async executePull(provider, registered, directory, callerSignal) {
		const facts = await this.resolveConnectionFacts(provider, registered, directory);
		const catalog = await this.readCatalogModels(provider, facts.registered);
		if (provider === "deepseek-account") {
			const snapshot = {
				provider,
				providerName: facts.providerName,
				models: catalog,
				source: catalog.length > 0 ? "upstream" : "empty",
				fetchedAt: this.now(),
				fetching: false
			};
			this.cache.set(provider, snapshot);
			this.onUpdate?.();
			return snapshot;
		}
		let endpointUrl;
		let upstreamModels;
		let pullError;
		if (facts.baseURL !== void 0 && facts.baseURL.length > 0) {
			const protocol = inferProtocol(provider, facts.api, facts.baseURL);
			try {
				endpointUrl = buildListingUrl(facts.baseURL, protocol);
				const headers = new Headers(facts.headers === void 0 ? void 0 : Object.entries(facts.headers));
				headers.set("accept", "application/json");
				for (const [key, value] of Object.entries(attributionHeaders())) headers.set(key, value);
				if (protocol === "anthropic") {
					headers.set("anthropic-version", ANTHROPIC_VERSION);
					if (facts.apiKey !== void 0) headers.set("x-api-key", facts.apiKey);
				} else if (protocol === "gemini") {
					if (facts.apiKey !== void 0) headers.set("x-goog-api-key", facts.apiKey);
				} else if (protocol === "deepseek") {
					if (facts.apiKey !== void 0) headers.set("x-api-key", facts.apiKey);
				} else if (facts.apiKey !== void 0) headers.set("authorization", `Bearer ${facts.apiKey}`);
				const signals = [this.lifetime.signal, AbortSignal.timeout(this.timeoutMs)];
				if (callerSignal !== void 0) signals.push(callerSignal);
				const response = await this.fetchFn(endpointUrl, {
					method: "GET",
					redirect: "error",
					headers,
					signal: AbortSignal.any(signals)
				});
				if (!response.ok) throw new Error(`HTTP ${String(response.status)} from ${endpointUrl}`);
				const text = await readBoundedText(response, endpointUrl);
				upstreamModels = parseUpstreamModelsPayload(JSON.parse(text), protocol);
			} catch (error) {
				pullError = error instanceof Error ? error.message : String(error);
			}
		} else if (facts.settingsNs !== void 0 && !facts.registered) try {
			upstreamModels = (await this.ctx.llm.discoverModels(facts.settingsNs, { provider }, callerSignal)).map((model) => ({
				id: model.id,
				name: model.name ?? model.id,
				...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
				...model.maxTokens === void 0 ? {} : { maxTokens: model.maxTokens },
				...model.inputModalities === void 0 ? {} : { inputModalities: [...model.inputModalities] }
			}));
		} catch (error) {
			pullError = error instanceof Error ? error.message : String(error);
		}
		else pullError = facts.baseURL === void 0 ? `No baseURL configured for provider "${provider}"` : void 0;
		let source;
		let models;
		if (upstreamModels !== void 0 && upstreamModels.length > 0) {
			source = "upstream";
			models = this.mergeModels(upstreamModels, catalog);
		} else if (catalog.length > 0) {
			source = "catalog";
			models = catalog;
		} else {
			source = "empty";
			models = [];
		}
		const snapshot = {
			provider,
			providerName: facts.providerName,
			models,
			source,
			fetchedAt: this.now(),
			fetching: false,
			...endpointUrl === void 0 ? {} : { endpointUrl },
			...pullError === void 0 ? {} : { error: pullError }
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
		const targets = /* @__PURE__ */ new Set();
		if (options.providers !== void 0 && options.providers.length > 0) {
			for (const provider of options.providers) if (provider.trim().length > 0) targets.add(provider.trim());
		} else for (const [id, entry] of known) if (entry.registered !== void 0) targets.add(id);
		await Promise.allSettled([...targets].map((provider) => this.pullProvider(provider, {
			...options.force === void 0 ? {} : { force: options.force },
			...options.signal === void 0 ? {} : { signal: options.signal }
		})));
		return this.getCache();
	}
};
//#endregion
//#region lib/types/index.js
/**
* Multi-LLM and multi-model failover polling middleware, one-shot content
* refusal fallback, runtime status service, and automatic upstream model
* discovery for DeepSeek Harness.
*
* @module @deepseek-ai/dsh-llm-failover
*/
var __runInitializers = function(thisArg, initializers, value) {
	var useValue = arguments.length > 2;
	for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
	return useValue ? value : void 0;
};
var __esDecorate = function(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
	function accept(f) {
		if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected");
		return f;
	}
	var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
	var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
	var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
	var _, done = false;
	for (var i = decorators.length - 1; i >= 0; i--) {
		var context = {};
		for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
		for (var p in contextIn.access) context.access[p] = contextIn.access[p];
		context.addInitializer = function(f) {
			if (done) throw new TypeError("Cannot add initializers after decoration has completed");
			extraInitializers.push(accept(f || null));
		};
		var result = (0, decorators[i])(kind === "accessor" ? {
			get: descriptor.get,
			set: descriptor.set
		} : descriptor[key], context);
		if (kind === "accessor") {
			if (result === void 0) continue;
			if (result === null || typeof result !== "object") throw new TypeError("Object expected");
			if (_ = accept(result.get)) descriptor.get = _;
			if (_ = accept(result.set)) descriptor.set = _;
			if (_ = accept(result.init)) initializers.unshift(_);
		} else if (_ = accept(result)) if (kind === "field") initializers.unshift(_);
		else descriptor[key] = _;
	}
	if (target) Object.defineProperty(target, contextIn.name, descriptor);
	done = true;
};
const DEFAULT_PULL_DEBOUNCE_MS = 500;
const MAX_RETRIED_REFUSAL_STEPS = 200;
const SESSION_REFUSAL_TTL_MS = 3e4;
const DEFAULT_COMPACTION_HEADROOM_TOKENS = 65536;
const DEFAULT_COMPACTION_THRESHOLD_RATIO = .8;
/**
* Determine whether a chunk carries non-empty visible/tool output that cannot
* be silently discarded before inline failover or refusal substitution.
* Leading `block-start`, `usage`, and empty text/reasoning deltas are buffered
* until a real visible chunk arrives.
*/
function hasVisibleOutput(chunk) {
	switch (chunk.type) {
		case "finish":
		case "usage":
		case "block-start": return false;
		case "text-delta":
		case "reasoning-delta": return chunk.text.length > 0;
		case "tool-call-delta": return true;
		case "block-end": {
			const block = chunk.block;
			if (block.type === "text") return block.text.length > 0;
			if (block.type === "reasoning") return block.text.length > 0;
			return true;
		}
		default: return true;
	}
}
/**
* Extract structured failure facts from an exception thrown directly by an
* adapter or downstream `llm/stream` listener.
*/
function normalizeThrownFailure(error) {
	if (typeof error === "object" && error !== null) {
		const embedded = Reflect.get(error, "failure");
		if (typeof embedded === "object" && embedded !== null && typeof Reflect.get(embedded, "code") === "string" && typeof Reflect.get(embedded, "message") === "string") return embedded;
		const rawMessage = Reflect.get(error, "message");
		const rawCode = Reflect.get(error, "code");
		const rawStatus = Reflect.get(error, "status");
		const message = typeof rawMessage === "string" && rawMessage.length > 0 ? rawMessage : String(error);
		const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : "UNKNOWN";
		const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : extractHttpStatus({
			code,
			message
		});
		return {
			code,
			message,
			...status === void 0 ? {} : { status }
		};
	}
	const message = typeof error === "string" && error.length > 0 ? error : String(error);
	const status = extractHttpStatus({
		code: "UNKNOWN",
		message
	});
	return {
		code: "UNKNOWN",
		message,
		...status === void 0 ? {} : { status }
	};
}
/**
* Check whether two route descriptors target the same provider, model, and
* optional reasoning effort.
*/
function isSameRoute(left, right) {
	return left.provider === right.provider && left.model === right.model && (left.reasoningEffort ?? "") === (right.reasoningEffort ?? "");
}
/**
* Strip provider-specific `replayState` when returning a `finish` chunk from a
* substituted route so subsequent turns back on the original model stay clean.
*/
function sanitizeSwitchedFinish(chunk, switchedRoute) {
	if (!switchedRoute || chunk.type !== "finish" || chunk.replayState === void 0) return chunk;
	const { replayState: _dropped, ...withoutReplay } = chunk;
	return withoutReplay;
}
/**
* Build a one-shot dispatch candidate for the configured refusal fallback model.
*/
function buildRefusalCandidate(fallback) {
	return {
		key: targetKeyOf(fallback.provider, fallback.model, fallback.reasoningEffort),
		provider: fallback.provider,
		model: fallback.model,
		...fallback.reasoningEffort === void 0 ? {} : { reasoningEffort: fallback.reasoningEffort },
		useNext: false
	};
}
/**
* Build a shallow rewritten request targeting a fallback or rotated candidate.
* Never mutates `options` because loop requests arrive deep-frozen.
* Strips inherited `reasoningEffort` when changing provider/model unless the
* candidate declares its own override, preventing `UNSUPPORTED_REASONING_EFFORT`.
*/
function rewriteRequestOptions(options, candidate) {
	const sameRoute = options.provider === candidate.provider && options.model === candidate.model;
	const base = {
		...options,
		provider: candidate.provider,
		model: candidate.model
	};
	if (candidate.reasoningEffort !== void 0) return {
		...base,
		reasoningEffort: candidate.reasoningEffort
	};
	if (!sameRoute) {
		const { reasoningEffort: _dropped, ...withoutEffort } = base;
		return withoutEffort;
	}
	return base;
}
/**
* Failover polling and upstream model discovery service (`ctx.llmFailover`).
* Intercepts `llm/stream` calls to rotate through configured LLM provider/model
* targets on matching upstream failures (for example HTTP 429, 500, and 403),
* and performs one-shot substitution when an upstream route refuses under
* content safety or moderation before returning to the original model.
*/
let LlmFailoverService = (() => {
	let _classSuper = TypertRemoteService;
	let _instanceExtraInitializers = [];
	let _getStatus_decorators;
	let _pullUpstreamModels_decorators;
	let _pullAllUpstreamModels_decorators;
	let _resetHealth_decorators;
	let _resetStats_decorators;
	let _adoptUpstreamModel_decorators;
	return class LlmFailoverService extends _classSuper {
		static {
			const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
			_getStatus_decorators = [Remote];
			_pullUpstreamModels_decorators = [Remote];
			_pullAllUpstreamModels_decorators = [Remote];
			_resetHealth_decorators = [Remote];
			_resetStats_decorators = [Remote];
			_adoptUpstreamModel_decorators = [Remote];
			__esDecorate(this, null, _getStatus_decorators, {
				kind: "method",
				name: "getStatus",
				static: false,
				private: false,
				access: {
					has: (obj) => "getStatus" in obj,
					get: (obj) => obj.getStatus
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _pullUpstreamModels_decorators, {
				kind: "method",
				name: "pullUpstreamModels",
				static: false,
				private: false,
				access: {
					has: (obj) => "pullUpstreamModels" in obj,
					get: (obj) => obj.pullUpstreamModels
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _pullAllUpstreamModels_decorators, {
				kind: "method",
				name: "pullAllUpstreamModels",
				static: false,
				private: false,
				access: {
					has: (obj) => "pullAllUpstreamModels" in obj,
					get: (obj) => obj.pullAllUpstreamModels
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _resetHealth_decorators, {
				kind: "method",
				name: "resetHealth",
				static: false,
				private: false,
				access: {
					has: (obj) => "resetHealth" in obj,
					get: (obj) => obj.resetHealth
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _resetStats_decorators, {
				kind: "method",
				name: "resetStats",
				static: false,
				private: false,
				access: {
					has: (obj) => "resetStats" in obj,
					get: (obj) => obj.resetStats
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _adoptUpstreamModel_decorators, {
				kind: "method",
				name: "adoptUpstreamModel",
				static: false,
				private: false,
				access: {
					has: (obj) => "adoptUpstreamModel" in obj,
					get: (obj) => obj.adoptUpstreamModel
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			if (_metadata) Object.defineProperty(this, Symbol.metadata, {
				enumerable: true,
				configurable: true,
				writable: true,
				value: _metadata
			});
		}
		config = __runInitializers(this, _instanceExtraInitializers);
		static inject = ["llm"];
		static Config = Config;
		pool = new FailoverPool();
		stats;
		puller;
		now;
		autoPullOnStart;
		pullDebounceMs;
		internalDispatches = /* @__PURE__ */ new WeakSet();
		pendingMidStreamRefusal = /* @__PURE__ */ new WeakMap();
		pendingMidStreamRefusalBySession = /* @__PURE__ */ new Map();
		pendingContextFallback = /* @__PURE__ */ new WeakMap();
		pendingContextFallbackBySession = /* @__PURE__ */ new Map();
		lastStreamRouteBySignal = /* @__PURE__ */ new WeakMap();
		midStreamRefusalRetriedSteps = /* @__PURE__ */ new Set();
		refreshTimer;
		debounceTimer;
		currentRefreshIntervalMs = 0;
		disposed = false;
		/**
		* @param ctx - Host plugin context carrying `llm`.
		* @param config - live volatile failover configuration.
		* @param internals - optional non-serializable transport and clock hooks.
		*/
		constructor(ctx, config, internals = {}) {
			super(ctx, "llmFailover", { namespace: "llmFailover" });
			this.config = config;
			this.now = internals.now ?? Date.now;
			this.stats = new FailoverStatsTracker(this.now());
			this.autoPullOnStart = internals.autoPullOnStart ?? true;
			this.pullDebounceMs = internals.pullDebounceMs ?? DEFAULT_PULL_DEBOUNCE_MS;
			this.puller = new UpstreamModelPuller(ctx, {
				...internals.fetch === void 0 ? {} : { fetch: internals.fetch },
				now: this.now,
				onUpdate: () => {
					this.emitStatusUpdated();
				}
			});
		}
		[Service.init]() {
			const ctx = this.ctx;
			ctx.inject(["settings"], (child) => {
				child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), "llm-failover: settings policy");
			});
			ctx.inject(["agents"], (child) => {
				const disposePreStep = child.on("agent/pre-step", (payload, next) => this.handleAgentPreStep(payload, next), true);
				const disposeRequestFinish = child.on("agent/request-finish", (payload, next) => this.handleAgentRequestFinish(payload, next));
				const disposeLegacyRequestError = child.on("agent/request-error", (payload, next) => this.handleLegacyAgentRequestError(payload, next));
				child.effect(() => () => {
					disposePreStep();
					disposeRequestFinish();
					disposeLegacyRequestError();
				}, "llm-failover: agent step and refusal hooks");
			});
			const disposeStream = ctx.on("llm/stream", (options, next) => this.handleStream(options, next));
			const disposeAdapters = ctx.on("llm/adapters-updated", () => {
				this.scheduleDebouncedPull();
			});
			const disposeCredentials = ctx.on("credentials/reference-updated", () => {
				this.scheduleDebouncedPull();
			});
			const disposeVolatile = ctx.on("loader/volatile-update", () => {
				this.syncRefreshTimer();
			});
			this.syncRefreshTimer();
			if (this.autoPullOnStart && snapshotConfig(this.config).autoPullModels) this.triggerBackgroundPull(false);
			ctx.effect(() => () => {
				this.disposed = true;
				disposeStream();
				disposeAdapters();
				disposeCredentials();
				disposeVolatile();
				if (this.refreshTimer !== void 0) {
					clearInterval(this.refreshTimer);
					this.refreshTimer = void 0;
				}
				if (this.debounceTimer !== void 0) {
					clearTimeout(this.debounceTimer);
					this.debounceTimer = void 0;
				}
				this.puller.dispose();
			}, "llm-failover: lifecycle cleanup");
		}
		emitStatusUpdated() {
			if (this.disposed) return;
			try {
				this.ctx.emit("llm-failover/status-updated");
			} catch (_listenerError) {}
		}
		syncRefreshTimer() {
			if (this.disposed) return;
			const settings = snapshotConfig(this.config);
			const desiredInterval = settings.autoPullModels && settings.modelRefreshIntervalMs > 0 ? settings.modelRefreshIntervalMs : 0;
			if (desiredInterval === this.currentRefreshIntervalMs && (desiredInterval === 0 || this.refreshTimer !== void 0)) return;
			if (this.refreshTimer !== void 0) {
				clearInterval(this.refreshTimer);
				this.refreshTimer = void 0;
			}
			this.currentRefreshIntervalMs = desiredInterval;
			if (desiredInterval > 0) {
				this.refreshTimer = setInterval(() => {
					this.triggerBackgroundPull(true);
				}, desiredInterval);
				this.refreshTimer.unref();
			}
		}
		scheduleDebouncedPull() {
			if (this.disposed || !snapshotConfig(this.config).autoPullModels) return;
			if (this.debounceTimer !== void 0) clearTimeout(this.debounceTimer);
			this.debounceTimer = setTimeout(() => {
				this.debounceTimer = void 0;
				this.triggerBackgroundPull(true);
			}, this.pullDebounceMs);
			this.debounceTimer.unref();
		}
		triggerBackgroundPull(force) {
			if (this.disposed) return;
			const settings = snapshotConfig(this.config);
			const configuredProviders = settings.targets.map((target) => target.provider).filter((provider) => provider.length > 0);
			const providers = new Set(configuredProviders);
			if (settings.refusalFallback.provider.length > 0) providers.add(settings.refusalFallback.provider);
			for (const info of this.ctx.llm.listProviders()) providers.add(info.id);
			if (providers.size === 0) return;
			this.puller.pullAll({
				providers: [...providers],
				force
			}).catch((error) => {
				this.ctx.logger.warn("llm-failover: background upstream model pull failed: %o", error);
			});
		}
		handleMidStreamRefusalFailure(params, next) {
			const settings = snapshotConfig(this.config);
			if (!settings.enabled || !hasRefusalFallback(settings)) return next();
			if (!isContentRefusal(params.failure, settings, params.signal)) return next();
			if (isSameRoute(params.route, settings.refusalFallback)) return next();
			const stepKey = `${params.sessionId}:${String(params.turn)}:${String(params.step)}`;
			if (this.midStreamRefusalRetriedSteps.has(stepKey)) return next();
			if (this.midStreamRefusalRetriedSteps.size >= MAX_RETRIED_REFUSAL_STEPS) {
				const oldest = this.midStreamRefusalRetriedSteps.values().next();
				if (!oldest.done) this.midStreamRefusalRetriedSteps.delete(oldest.value);
			}
			this.midStreamRefusalRetriedSteps.add(stepKey);
			const override = {
				fromProvider: params.route.provider,
				fromModel: params.route.model,
				failure: params.failure,
				fallback: settings.refusalFallback
			};
			this.pendingMidStreamRefusal.set(params.signal, override);
			if (params.sessionId.length > 0) this.pendingMidStreamRefusalBySession.set(params.sessionId, {
				override,
				expiresAt: this.now() + SESSION_REFUSAL_TTL_MS
			});
			this.ctx.logger.warn("llm-failover: mid-stream refusal on %s/%s (%s); retrying step once via %s/%s", params.route.provider, params.route.model, params.failure.code, settings.refusalFallback.provider, settings.refusalFallback.model);
			return Promise.resolve({ kind: "retry" });
		}
		handleAgentRequestFinish(payload, next) {
			if (payload.reason.kind !== "error") return next();
			return this.handleMidStreamRefusalFailure({
				sessionId: payload.agent.session.id,
				turn: payload.turn,
				step: payload.step,
				route: payload.config,
				failure: payload.reason.failure,
				signal: payload.signal
			}, next);
		}
		handleLegacyAgentRequestError(payload, next) {
			const recorded = this.lastStreamRouteBySignal.get(payload.signal);
			let route;
			if (recorded !== void 0) route = recorded;
			else {
				const current = payload.agent.model.current();
				if (current !== void 0) route = {
					provider: current.provider,
					model: current.model,
					...current.reasoningEffort === void 0 ? {} : { reasoningEffort: current.reasoningEffort }
				};
				else route = {
					provider: payload.provider,
					model: ""
				};
			}
			return this.handleMidStreamRefusalFailure({
				sessionId: payload.agent.session.id,
				turn: payload.turn,
				step: payload.step,
				route,
				failure: payload.failure,
				signal: payload.signal
			}, next);
		}
		async resolveContextWindow(provider, model, signal) {
			try {
				const windowSize = (await this.ctx.llm.resolveModelInfo(provider, model, signal)).context?.contextWindow;
				if (typeof windowSize === "number" && Number.isFinite(windowSize) && windowSize > 0) return windowSize;
			} catch {}
			const cached = this.puller.getCache()[provider]?.models.find((item) => item.id === model)?.contextWindow;
			return typeof cached === "number" && Number.isFinite(cached) && cached > 0 ? cached : void 0;
		}
		async findLargerContextFallback(current, settings, requiredTokens, currentWindow, signal) {
			const now = this.now();
			const poolTargets = activePoolOf(settings);
			const candidates = [];
			const seen = /* @__PURE__ */ new Set();
			const addCandidate = (provider, model, reasoningEffort, targetId) => {
				if (provider.length === 0 || model.length === 0) return;
				if (provider === current.provider && model === current.model) return;
				const key = targetKeyOf(provider, model, reasoningEffort);
				if (seen.has(key) || this.pool.isCoolingDown(key, now)) return;
				seen.add(key);
				candidates.push({
					key,
					provider,
					model,
					...reasoningEffort === void 0 ? {} : { reasoningEffort },
					...targetId === void 0 ? {} : { targetId },
					useNext: false
				});
			};
			for (const target of poolTargets) addCandidate(target.provider, target.model, target.reasoningEffort, target.id);
			if (hasRefusalFallback(settings)) addCandidate(settings.refusalFallback.provider, settings.refusalFallback.model, settings.refusalFallback.reasoningEffort);
			let best;
			for (const candidate of candidates) {
				if (signal.aborted) return void 0;
				const windowSize = await this.resolveContextWindow(candidate.provider, candidate.model, signal);
				if (windowSize === void 0) continue;
				if (currentWindow !== void 0 && windowSize <= currentWindow) continue;
				if (requiredTokens !== void 0 && windowSize <= requiredTokens) continue;
				if (best === void 0 || windowSize > best.contextWindow) best = {
					candidate,
					contextWindow: windowSize
				};
			}
			return best?.candidate;
		}
		async handleAgentPreStep(payload, next) {
			const settings = snapshotConfig(this.config);
			if (!settings.enabled || payload.signal.aborted) return next();
			const { agent, signal, modelSelection } = payload;
			const previousHeader = agent.session.requestHeader();
			const isModelSwitch = previousHeader !== void 0 && previousHeader.config.provider.length > 0 && previousHeader.config.model.length > 0 && (previousHeader.config.provider !== modelSelection.provider || previousHeader.config.model !== modelSelection.model);
			const pruner = this.ctx.get("toolResultPruner");
			const compaction = this.ctx.get("compaction");
			const meter = this.ctx.get("tokenMeter");
			let targetWindow;
			let proposedHeader;
			let aggressiveCompactionAttempted = false;
			if (isModelSwitch) {
				targetWindow = await this.resolveContextWindow(modelSelection.provider, modelSelection.model, signal);
				if (targetWindow !== void 0 && typeof meter?.measure === "function") {
					const nextConfig = {
						...previousHeader.config,
						provider: modelSelection.provider,
						model: modelSelection.model
					};
					const { adapterDefaults: _ignored, ...restHeader } = previousHeader;
					proposedHeader = {
						...restHeader,
						config: nextConfig
					};
					const safeThreshold = Math.max(1, Math.min(Math.floor(targetWindow * DEFAULT_COMPACTION_THRESHOLD_RATIO), targetWindow - DEFAULT_COMPACTION_HEADROOM_TOKENS));
					let currentTokens = meter.measure(agent.session, proposedHeader).totalTokens;
					if (currentTokens >= safeThreshold) try {
						pruner?.pruneSession?.(agent.session);
						currentTokens = meter.measure(agent.session, proposedHeader).totalTokens;
					} catch (pruneError) {
						this.ctx.logger.warn("llm-failover: pre-switch tool pruning failed: %o", pruneError);
					}
					if (currentTokens >= safeThreshold && typeof compaction?.compactIfNeeded === "function") {
						aggressiveCompactionAttempted = true;
						this.ctx.logger.warn("llm-failover: switching to %s/%s (%d estimated tokens >= %d); running aggressive full-surface compaction", modelSelection.provider, modelSelection.model, currentTokens, safeThreshold);
						try {
							await compaction.compactIfNeeded(agent, "context-overflow", signal);
						} catch (compactError) {
							if (signal.aborted) throw compactError;
							this.ctx.logger.warn("llm-failover: pre-switch aggressive compaction failed: %o", compactError);
						}
					}
				}
			}
			try {
				return await next();
			} catch (error) {
				if (signal.aborted) throw error;
				const failure = normalizeThrownFailure(error);
				if (!isContextWindowExceeded(failure, signal)) throw error;
				if (!aggressiveCompactionAttempted && typeof compaction?.compactIfNeeded === "function") try {
					pruner?.pruneSession?.(agent.session);
					await compaction.compactIfNeeded(agent, "context-overflow", signal);
				} catch (compactError) {
					if (signal.aborted) throw compactError;
					this.ctx.logger.warn("llm-failover: fallback aggressive compaction failed: %o", compactError);
				}
				if (targetWindow === void 0) targetWindow = await this.resolveContextWindow(modelSelection.provider, modelSelection.model, signal);
				const estimatedTokens = typeof meter?.measure === "function" ? meter.measure(agent.session, proposedHeader).totalTokens : void 0;
				const largerCandidate = await this.findLargerContextFallback(modelSelection, settings, estimatedTokens, targetWindow, signal);
				if (largerCandidate === void 0) throw error;
				const override = {
					fromProvider: modelSelection.provider,
					fromModel: modelSelection.model,
					failure,
					candidate: largerCandidate
				};
				this.pendingContextFallback.set(signal, override);
				if (agent.session.id.length > 0) this.pendingContextFallbackBySession.set(agent.session.id, {
					override,
					expiresAt: this.now() + SESSION_REFUSAL_TTL_MS
				});
				this.ctx.logger.warn("llm-failover: %s/%s failed compaction (%s); automatically routing step to larger-context target %s/%s", modelSelection.provider, modelSelection.model, failure.code, largerCandidate.provider, largerCandidate.model);
				return {
					kind: "enter",
					messages: payload.messages
				};
			}
		}
		consumePendingContextFallback(options) {
			const sessionKey = options.sessionId === void 0 ? "" : String(options.sessionId);
			if (options.signal !== void 0) {
				const bySignal = this.pendingContextFallback.get(options.signal);
				if (bySignal !== void 0) {
					this.pendingContextFallback.delete(options.signal);
					if (sessionKey.length > 0) this.pendingContextFallbackBySession.delete(sessionKey);
					return bySignal;
				}
			}
			if (sessionKey.length > 0) {
				const bySession = this.pendingContextFallbackBySession.get(sessionKey);
				if (bySession !== void 0) {
					this.pendingContextFallbackBySession.delete(sessionKey);
					if (this.now() <= bySession.expiresAt) return bySession.override;
				}
			}
		}
		async *executeContextOverride(options, override) {
			const { candidate } = override;
			this.stats.recordRequest(false);
			this.stats.recordModelCallStart(candidate.provider, candidate.model, "failover", this.now());
			const rewritten = rewriteRequestOptions(options, candidate);
			this.internalDispatches.add(rewritten);
			const iterator = this.ctx.llm.stream(rewritten)[Symbol.asyncIterator]();
			const switchedRoute = candidate.provider !== options.provider || candidate.model !== options.model;
			let completed = false;
			try {
				while (true) {
					const item = await iterator.next();
					if (item.done) {
						completed = true;
						break;
					}
					const chunk = item.value;
					if (chunk.type === "finish") {
						completed = true;
						const timestamp = this.now();
						const switchStatus = extractHttpStatus(override.failure);
						if (chunk.reason.kind === "error" || chunk.reason.kind === "aborted") {
							if (chunk.reason.kind === "error") {
								const errStatus = extractHttpStatus(chunk.reason.failure);
								this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "error");
								this.stats.recordUpstreamError({
									kind: "other",
									...errStatus === void 0 ? {} : { status: errStatus },
									code: chunk.reason.failure.code,
									message: chunk.reason.failure.message,
									provider: candidate.provider,
									model: candidate.model,
									now: timestamp
								});
							} else this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "aborted");
							this.stats.recordFailoverSwitchOutcome(false);
							this.pool.recordSwitch({
								timestamp,
								fromProvider: override.fromProvider,
								fromModel: override.fromModel,
								toProvider: candidate.provider,
								toModel: candidate.model,
								...switchStatus === void 0 ? {} : { status: switchStatus },
								code: override.failure.code,
								message: override.failure.message,
								succeeded: false,
								trigger: "failover"
							});
						} else {
							this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "success");
							this.stats.recordFailoverSwitchOutcome(true);
							this.pool.recordSuccess(candidate.key, timestamp);
							this.pool.recordSwitch({
								timestamp,
								fromProvider: override.fromProvider,
								fromModel: override.fromModel,
								toProvider: candidate.provider,
								toModel: candidate.model,
								...switchStatus === void 0 ? {} : { status: switchStatus },
								code: override.failure.code,
								message: override.failure.message,
								succeeded: true,
								trigger: "failover"
							});
						}
						this.emitStatusUpdated();
						yield sanitizeSwitchedFinish(chunk, switchedRoute);
						return;
					}
					yield chunk;
				}
			} finally {
				if (!completed) {
					this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "aborted");
					this.stats.recordFailoverSwitchOutcome(false);
					const close = iterator.return?.bind(iterator);
					if (close !== void 0) await close();
				}
			}
		}
		consumePendingMidStreamRefusal(options) {
			const sessionKey = options.sessionId === void 0 ? "" : String(options.sessionId);
			if (options.signal !== void 0) {
				const bySignal = this.pendingMidStreamRefusal.get(options.signal);
				if (bySignal !== void 0) {
					this.pendingMidStreamRefusal.delete(options.signal);
					if (sessionKey.length > 0) this.pendingMidStreamRefusalBySession.delete(sessionKey);
					return bySignal;
				}
			}
			if (sessionKey.length > 0) {
				const bySession = this.pendingMidStreamRefusalBySession.get(sessionKey);
				if (bySession !== void 0) {
					this.pendingMidStreamRefusalBySession.delete(sessionKey);
					if (this.now() <= bySession.expiresAt) return bySession.override;
				}
			}
		}
		handleStream(options, next) {
			if (this.internalDispatches.has(options)) return next();
			const settings = snapshotConfig(this.config);
			if (!settings.enabled || options.signal?.aborted === true) return next();
			const refusalOverride = this.consumePendingMidStreamRefusal(options);
			if (refusalOverride !== void 0) return this.executeRefusalOverride(options, refusalOverride);
			const contextOverride = this.consumePendingContextFallback(options);
			if (contextOverride !== void 0) return this.executeContextOverride(options, contextOverride);
			if (options.signal !== void 0) this.lastStreamRouteBySignal.set(options.signal, {
				provider: options.provider,
				model: options.model,
				...options.reasoningEffort === void 0 ? {} : { reasoningEffort: options.reasoningEffort }
			});
			const candidates = this.pool.buildAttemptPlan(options, settings, this.now());
			if (candidates.length === 0) {
				if (!hasRefusalFallback(settings)) return this.observePassthroughStream(options, next, settings);
				const originalCandidate = {
					key: targetKeyOf(options.provider, options.model, options.reasoningEffort),
					provider: options.provider,
					model: options.model,
					...options.reasoningEffort === void 0 ? {} : { reasoningEffort: options.reasoningEffort },
					useNext: true
				};
				return this.executeWithFailover(options, next, [originalCandidate], settings, 0);
			}
			const poolSize = settings.strategy === "round-robin" ? candidates.length : activePoolOf(settings).length;
			return this.executeWithFailover(options, next, candidates, settings, poolSize);
		}
		async *observePassthroughStream(options, next, settings) {
			this.stats.recordRequest(false);
			this.stats.recordModelCallStart(options.provider, options.model, "primary", this.now());
			const iterator = next()[Symbol.asyncIterator]();
			let completed = false;
			try {
				while (true) {
					const item = await iterator.next();
					if (item.done) {
						completed = true;
						break;
					}
					const chunk = item.value;
					if (chunk.type === "finish") {
						completed = true;
						const timestamp = this.now();
						const { reason } = chunk;
						if (reason.kind === "error") {
							const refused = isContentRefusal(reason.failure, settings, options.signal);
							const status = extractHttpStatus(reason.failure);
							this.stats.recordModelCallOutcome(options.provider, options.model, refused ? "refusal" : "error");
							this.stats.recordUpstreamError({
								kind: refused ? "refusal" : "other",
								...status === void 0 ? {} : { status },
								code: reason.failure.code,
								message: reason.failure.message,
								provider: options.provider,
								model: options.model,
								now: timestamp
							});
						} else if (reason.kind === "aborted") this.stats.recordModelCallOutcome(options.provider, options.model, "aborted");
						else this.stats.recordModelCallOutcome(options.provider, options.model, "success");
						this.emitStatusUpdated();
						yield chunk;
						return;
					}
					yield chunk;
				}
			} finally {
				if (!completed) {
					this.stats.recordModelCallOutcome(options.provider, options.model, "aborted");
					const close = iterator.return?.bind(iterator);
					if (close !== void 0) await close();
				}
			}
		}
		async *executeRefusalOverride(options, override) {
			const candidate = buildRefusalCandidate(override.fallback);
			if (options.signal !== void 0) this.lastStreamRouteBySignal.set(options.signal, {
				provider: candidate.provider,
				model: candidate.model,
				...candidate.reasoningEffort === void 0 ? {} : { reasoningEffort: candidate.reasoningEffort }
			});
			this.stats.recordModelCallStart(candidate.provider, candidate.model, "refusal-fallback", this.now());
			const rewritten = rewriteRequestOptions(options, candidate);
			this.internalDispatches.add(rewritten);
			const iterator = this.ctx.llm.stream(rewritten)[Symbol.asyncIterator]();
			const switchedRoute = candidate.provider !== options.provider || candidate.model !== options.model;
			let completed = false;
			try {
				while (true) {
					const item = await iterator.next();
					if (item.done) {
						completed = true;
						break;
					}
					const chunk = item.value;
					if (chunk.type === "finish") {
						completed = true;
						const timestamp = this.now();
						const switchStatus = extractHttpStatus(override.failure);
						if (chunk.reason.kind === "error" || chunk.reason.kind === "aborted") {
							if (chunk.reason.kind === "error") {
								const fallbackStatus = extractHttpStatus(chunk.reason.failure);
								this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "error");
								this.stats.recordUpstreamError({
									kind: "other",
									...fallbackStatus === void 0 ? {} : { status: fallbackStatus },
									code: chunk.reason.failure.code,
									message: chunk.reason.failure.message,
									provider: candidate.provider,
									model: candidate.model,
									now: timestamp
								});
							} else this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "aborted");
							this.stats.recordRefusalFallbackOutcome(false);
							this.pool.recordSwitch({
								timestamp,
								fromProvider: override.fromProvider,
								fromModel: override.fromModel,
								toProvider: candidate.provider,
								toModel: candidate.model,
								...switchStatus === void 0 ? {} : { status: switchStatus },
								code: override.failure.code,
								message: override.failure.message,
								succeeded: false,
								trigger: "refusal"
							});
						} else {
							this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "success");
							this.stats.recordRefusalFallbackOutcome(true);
							this.pool.recordSuccess(candidate.key, timestamp);
							if (override.rewindRoundRobin !== void 0 && override.rewindRoundRobin > 0) this.pool.rewindCursor(override.rewindRoundRobin);
							this.pool.recordSwitch({
								timestamp,
								fromProvider: override.fromProvider,
								fromModel: override.fromModel,
								toProvider: candidate.provider,
								toModel: candidate.model,
								...switchStatus === void 0 ? {} : { status: switchStatus },
								code: override.failure.code,
								message: override.failure.message,
								succeeded: true,
								trigger: "refusal"
							});
						}
						this.emitStatusUpdated();
						yield sanitizeSwitchedFinish(chunk, switchedRoute);
						return;
					}
					yield chunk;
				}
			} finally {
				if (!completed) {
					this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "aborted");
					this.stats.recordRefusalFallbackOutcome(false);
					const close = iterator.return?.bind(iterator);
					if (close !== void 0) await close();
				}
			}
		}
		async *executeWithFailover(options, next, candidates, settings, poolSize) {
			const firstCandidate = candidates[0];
			const roundRobinRotated = settings.strategy === "round-robin" && firstCandidate !== void 0 && (firstCandidate.provider !== options.provider || firstCandidate.model !== options.model);
			this.stats.recordRequest(roundRobinRotated);
			let pendingSwitchFrom;
			for (let index = 0; index < candidates.length; index += 1) {
				const candidate = candidates[index];
				if (candidate === void 0) continue;
				const nextCandidate = candidates[index + 1];
				const hasNext = nextCandidate !== void 0;
				const switchedRoute = candidate.provider !== options.provider || candidate.model !== options.model;
				if (options.signal !== void 0) {
					const effort = candidate.useNext ? options.reasoningEffort : candidate.reasoningEffort;
					this.lastStreamRouteBySignal.set(options.signal, {
						provider: candidate.provider,
						model: candidate.model,
						...effort === void 0 ? {} : { reasoningEffort: effort }
					});
				}
				this.stats.recordModelCallStart(candidate.provider, candidate.model, index === 0 ? "primary" : "failover", this.now());
				let iterator;
				let emittedOutput = false;
				let completed = false;
				let retryNextCandidate = false;
				const bufferedChunks = [];
				let terminalFailure;
				try {
					let stream;
					if (candidate.useNext) stream = next();
					else {
						const rewritten = rewriteRequestOptions(options, candidate);
						this.internalDispatches.add(rewritten);
						stream = this.ctx.llm.stream(rewritten);
					}
					iterator = stream[Symbol.asyncIterator]();
					while (true) {
						const item = await iterator.next();
						if (item.done) {
							completed = true;
							for (const buffered of bufferedChunks) yield buffered;
							bufferedChunks.length = 0;
							break;
						}
						const chunk = item.value;
						if (chunk.type === "finish") {
							completed = true;
							const { reason } = chunk;
							if (reason.kind === "error" || reason.kind === "aborted") {
								if (reason.kind === "error") {
									terminalFailure = {
										failure: reason.failure,
										chunk
									};
									break;
								}
								this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "aborted");
								if (pendingSwitchFrom !== void 0) this.stats.recordFailoverSwitchOutcome(false);
								this.emitStatusUpdated();
								for (const buffered of bufferedChunks) yield buffered;
								bufferedChunks.length = 0;
								yield sanitizeSwitchedFinish(chunk, switchedRoute);
								return;
							}
							const timestamp = this.now();
							this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "success");
							this.pool.recordSuccess(candidate.key, timestamp);
							if (pendingSwitchFrom !== void 0) {
								this.stats.recordFailoverSwitchOutcome(true);
								const switchStatus = extractHttpStatus(pendingSwitchFrom.failure);
								this.pool.recordSwitch({
									timestamp,
									fromProvider: pendingSwitchFrom.provider,
									fromModel: pendingSwitchFrom.model,
									toProvider: candidate.provider,
									toModel: candidate.model,
									...switchStatus === void 0 ? {} : { status: switchStatus },
									code: pendingSwitchFrom.failure.code,
									message: pendingSwitchFrom.failure.message,
									succeeded: true,
									trigger: "failover"
								});
							}
							this.emitStatusUpdated();
							for (const buffered of bufferedChunks) yield buffered;
							bufferedChunks.length = 0;
							yield sanitizeSwitchedFinish(chunk, switchedRoute);
							return;
						}
						if (!emittedOutput) {
							if (!hasVisibleOutput(chunk)) {
								bufferedChunks.push(chunk);
								continue;
							}
							emittedOutput = true;
							for (const buffered of bufferedChunks) yield buffered;
							bufferedChunks.length = 0;
						}
						yield chunk;
					}
				} catch (error) {
					completed = true;
					if (options.signal?.aborted === true) {
						this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "aborted");
						if (pendingSwitchFrom !== void 0) this.stats.recordFailoverSwitchOutcome(false);
						throw error;
					}
					terminalFailure = {
						failure: normalizeThrownFailure(error),
						thrown: error
					};
				} finally {
					if (!completed) {
						this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "aborted");
						if (pendingSwitchFrom !== void 0) this.stats.recordFailoverSwitchOutcome(false);
						const close = iterator?.return?.bind(iterator);
						if (close !== void 0) await close();
					}
				}
				if (terminalFailure !== void 0) {
					const { failure, chunk, thrown } = terminalFailure;
					if (hasRefusalFallback(settings) && isContentRefusal(failure, settings, options.signal) && !isSameRoute(candidate, settings.refusalFallback)) {
						const timestamp = this.now();
						const status = extractHttpStatus(failure);
						this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "refusal");
						this.stats.recordUpstreamError({
							kind: "refusal",
							...status === void 0 ? {} : { status },
							code: failure.code,
							message: failure.message,
							provider: candidate.provider,
							model: candidate.model,
							now: timestamp
						});
						if (pendingSwitchFrom !== void 0) this.stats.recordFailoverSwitchOutcome(false);
						if (!emittedOutput) {
							bufferedChunks.length = 0;
							this.ctx.logger.warn("llm-failover: %s/%s refused (%s); invoking one-shot fallback %s/%s", candidate.provider, candidate.model, failure.code, settings.refusalFallback.provider, settings.refusalFallback.model);
							const rewindRoundRobin = settings.strategy === "round-robin" && index === 0 ? poolSize : 0;
							yield* this.executeRefusalOverride(options, {
								fromProvider: candidate.provider,
								fromModel: candidate.model,
								failure,
								fallback: settings.refusalFallback,
								...rewindRoundRobin > 0 ? { rewindRoundRobin } : {}
							});
							return;
						}
						this.emitStatusUpdated();
						if (chunk !== void 0) {
							yield sanitizeSwitchedFinish(chunk, switchedRoute);
							return;
						}
						throw thrown;
					}
					const failed = shouldFailover(failure, settings, options.signal) || isContextWindowExceeded(failure, options.signal) && hasNext;
					const timestamp = this.now();
					const status = extractHttpStatus(failure);
					this.stats.recordModelCallOutcome(candidate.provider, candidate.model, "error");
					this.stats.recordUpstreamError({
						kind: failed ? "failover" : "other",
						...status === void 0 ? {} : { status },
						code: failure.code,
						message: failure.message,
						provider: candidate.provider,
						model: candidate.model,
						now: timestamp
					});
					if (pendingSwitchFrom !== void 0) this.stats.recordFailoverSwitchOutcome(false);
					if (failed) {
						this.pool.recordFailure(candidate.key, failure, settings, timestamp);
						if (pendingSwitchFrom !== void 0) {
							const switchStatus = extractHttpStatus(pendingSwitchFrom.failure);
							this.pool.recordSwitch({
								timestamp,
								fromProvider: pendingSwitchFrom.provider,
								fromModel: pendingSwitchFrom.model,
								toProvider: candidate.provider,
								toModel: candidate.model,
								...switchStatus === void 0 ? {} : { status: switchStatus },
								code: pendingSwitchFrom.failure.code,
								message: pendingSwitchFrom.failure.message,
								succeeded: false,
								trigger: "failover"
							});
						}
						this.emitStatusUpdated();
						if (!emittedOutput && hasNext) {
							bufferedChunks.length = 0;
							this.ctx.logger.warn("llm-failover: %s/%s failed (%s status=%s); switching to %s/%s", candidate.provider, candidate.model, failure.code, String(extractHttpStatus(failure) ?? "n/a"), nextCandidate.provider, nextCandidate.model);
							pendingSwitchFrom = {
								provider: candidate.provider,
								model: candidate.model,
								failure
							};
							retryNextCandidate = true;
						}
					} else this.emitStatusUpdated();
					if (!retryNextCandidate) {
						for (const buffered of bufferedChunks) yield buffered;
						bufferedChunks.length = 0;
						if (chunk !== void 0) {
							yield sanitizeSwitchedFinish(chunk, switchedRoute);
							return;
						}
						throw thrown;
					}
				}
				if (!retryNextCandidate) return;
			}
		}
		/**
		* Read the live failover runtime status, target health, recent switches, and
		* cached upstream model lists.
		* @returns detached runtime status snapshot.
		*/
		getStatus() {
			const settings = snapshotConfig(this.config);
			const now = this.now();
			return {
				enabled: settings.enabled,
				strategy: settings.strategy,
				maxTargets: settings.maxTargets,
				activeCursor: this.pool.activeCursor,
				refusalFallback: settings.refusalFallback,
				refusalFallbackCount: this.stats.successfulRefusalFallbacks,
				stats: this.stats.snapshot(),
				targets: this.pool.snapshotTargets(settings, now),
				recentEvents: this.pool.snapshotEvents(),
				upstreamCache: this.puller.getCache()
			};
		}
		/**
		* Pull upstream models for one provider route and update the shared cache.
		* @param provider - registered or configured provider route id.
		* @param force - bypass cached upstream results when `true`.
		* @returns updated provider model snapshot.
		*/
		pullUpstreamModels(provider, force) {
			return this.puller.pullProvider(provider, { force: force ?? true });
		}
		/**
		* Pull upstream models for every registered provider and every provider
		* referenced by configured failover targets or the refusal fallback target.
		* @returns updated snapshot map keyed by provider id.
		*/
		pullAllUpstreamModels() {
			const settings = snapshotConfig(this.config);
			const providers = new Set(this.ctx.llm.listProviders().map((info) => info.id));
			for (const target of settings.targets) if (target.provider.length > 0) providers.add(target.provider);
			if (settings.refusalFallback.provider.length > 0) providers.add(settings.refusalFallback.provider);
			return this.puller.pullAll({
				providers: [...providers],
				force: true
			});
		}
		/**
		* Reset health and cooldown state for one target slot id, or all routes when omitted.
		* @param targetId - optional configured slot id.
		* @returns updated runtime status snapshot.
		*/
		resetHealth(targetId) {
			const settings = snapshotConfig(this.config);
			this.pool.resetHealth(settings.targets, targetId);
			this.emitStatusUpdated();
			return this.getStatus();
		}
		/**
		* Clear cumulative failover statistics, model call breakdowns, error-reason
		* buckets, and recent transition logs without clearing active cooldowns.
		* @returns updated runtime status snapshot.
		*/
		resetStats() {
			this.stats.reset(this.now());
			this.pool.clearEvents();
			this.emitStatusUpdated();
			return this.getStatus();
		}
		/**
		* Append a pulled upstream model to a provider's explicit `models` list in
		* settings when one exists and does not already include `model.id`. This lets
		* adapters such as `llm-pi-ai` route to newly discovered upstream models
		* without manual duplication in Settings -> Models.
		* @param provider - configurable provider route id.
		* @param model - pulled upstream model metadata to adopt.
		* @returns whether the provider settings list was modified.
		*/
		async adoptUpstreamModel(provider, model) {
			const modelId = model.id.trim();
			if (provider.trim().length === 0 || modelId.length === 0) return { adopted: false };
			const settingsService = this.ctx.get("settings");
			if (settingsService === void 0 || !settingsService.writable) return { adopted: false };
			const entry = this.ctx.llm.listConfigurableProviders().find((item) => item.provider === provider);
			if (entry === void 0) return { adopted: false };
			const descriptor = settingsService.describe({ redactSecrets: true }).find((item) => item.ns === entry.settingsNs);
			if (descriptor === void 0) return { adopted: false };
			let profile = descriptor.value;
			for (const segment of entry.settingsPath) {
				if (typeof profile !== "object" || profile === null || Array.isArray(profile)) return { adopted: false };
				profile = Reflect.get(profile, segment);
			}
			if (typeof profile !== "object" || profile === null || Array.isArray(profile)) return { adopted: false };
			const existingModels = Reflect.get(profile, "models");
			if (!Array.isArray(existingModels)) return { adopted: false };
			if (existingModels.some((item) => typeof item === "object" && item !== null && Reflect.get(item, "id") === modelId)) return { adopted: false };
			const added = {
				id: modelId,
				name: model.name.trim().length > 0 ? model.name.trim() : modelId,
				...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
				...model.maxTokens === void 0 ? {} : { maxTokens: model.maxTokens }
			};
			const existingList = existingModels;
			await settingsService.mutate(entry.settingsNs, [{
				op: "set",
				path: [...entry.settingsPath, "models"],
				value: [...existingList, added]
			}], descriptor.revision);
			return { adopted: true };
		}
	};
})();
/** Plugin name used by Cordis Loader metadata. */
const name = "llm-failover";
/** Required Cordis services for {@link LlmFailoverService}. */
const inject = ["llm"];
//#endregion
export { Config, DEFAULT_COOLDOWN_MS, DEFAULT_MAX_TARGETS, DEFAULT_MODEL_REFRESH_INTERVAL_MS, DEFAULT_TRIGGER_CODES, DEFAULT_TRIGGER_STATUSES, FailoverPool, FailoverStatsTracker, LlmFailoverService, LlmFailoverService as default, MAX_COOLDOWN_MS, MAX_ERROR_REASON_STATS, MAX_ERROR_SAMPLE_LENGTH, MAX_MODEL_CALL_STATS, MAX_RECENT_EVENTS, MAX_TARGETS_LIMIT, UpstreamModelPuller, activePoolOf, buildListingUrl, effectiveCooldownMs, extractHttpStatus, hasRefusalFallback, inject, isContentRefusal, isContextWindowExceeded, name, parseUpstreamModelsPayload, shouldFailover, snapshotConfig, targetKeyOf };
