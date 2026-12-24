/**
 * Failure matching rules deciding whether an upstream LLM error triggers
 * failover polling to the next configured target.
 *
 * @module @deepseek-ai/dsh-llm-failover/matcher
 */
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
import type { FailoverSettings } from './types.ts';
/**
 * Extract an HTTP status code from a structured {@link LlmFailure} or its diagnostic message.
 * @param failure - normalized terminal failure from an adapter stream.
 * @returns HTTP status in `100..599` when identifiable, otherwise `undefined`.
 */
export declare function extractHttpStatus(failure: LlmFailure): number | undefined;
/**
 * Decide whether a terminal failure should trigger polling to the next target.
 * Aborts and caller cancellations never fail over.
 * @param failure - terminal failure facts reported by the attempted route.
 * @param settings - current failover settings snapshot.
 * @param signal - caller cancellation signal, when present.
 * @returns `true` when the failure matches configured statuses or error codes.
 */
export declare function shouldFailover(failure: LlmFailure, settings: FailoverSettings, signal?: AbortSignal): boolean;
/**
 * Check whether one-shot refusal fallback is enabled with a complete provider/model target.
 * @param settings - current failover settings snapshot.
 * @returns `true` when refusal fallback is enabled and names both provider and model.
 */
export declare function hasRefusalFallback(settings: FailoverSettings): boolean;
/**
 * Decide whether a terminal failure represents a content-safety, moderation, or morality refusal.
 * Aborts and caller cancellations are never classified as refusals.
 * @param failure - terminal failure facts reported by the attempted route.
 * @param settings - current failover settings snapshot carrying custom refusal keywords.
 * @param signal - caller cancellation signal, when present.
 * @returns `true` when the failure indicates a moderation refusal.
 */
export declare function isContentRefusal(failure: LlmFailure, settings: FailoverSettings, signal?: AbortSignal): boolean;
/**
 * Decide whether a failure indicates that the request exceeded the model's
 * context window or failed model-switch compaction due to context size.
 * @param failure - normalized failure facts from a stream or pre-step hook.
 * @param signal - optional caller cancellation signal.
 * @returns `true` when the failure is a context-window overflow.
 */
export declare function isContextWindowExceeded(failure: LlmFailure, signal?: AbortSignal): boolean;
//# sourceMappingURL=matcher.d.ts.map