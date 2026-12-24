/**
 * Failure matching rules deciding whether an upstream LLM error triggers
 * failover polling to the next configured target.
 *
 * @module @deepseek-ai/dsh-llm-failover/matcher
 */

import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { FailoverSettings } from './types.ts'

const LEADING_STATUS = /^([45]\d\d)\b/
const STRUCTURED_STATUS = /\b(?:HTTP|status|code|error)[\s:=(\[]*([45]\d\d)\b/i

/**
 * Extract an HTTP status code from a structured {@link LlmFailure} or its diagnostic message.
 * @param failure - normalized terminal failure from an adapter stream.
 * @returns HTTP status in `100..599` when identifiable, otherwise `undefined`.
 */
export function extractHttpStatus(failure: LlmFailure): number | undefined {
  if (
    typeof failure.status === 'number'
    && Number.isInteger(failure.status)
    && failure.status >= 100
    && failure.status <= 599
  ) {
    return failure.status
  }
  const leading = LEADING_STATUS.exec(failure.message)?.[1]
  if (leading !== undefined) return Number(leading)
  const structured = STRUCTURED_STATUS.exec(failure.message)?.[1]
  if (structured !== undefined) return Number(structured)
  return undefined
}

const BUILTIN_REFUSAL_CODE_PATTERN = /^(?:CONTENT_REFUSED|CONTENT_FILTER(?:ED)?|CONTENT_BLOCKED|REQUEST_BLOCKED|SAFETY(?:_BLOCKED)?|MODERATION(?:_BLOCKED)?|PROHIBITED_CONTENT|POLICY_VIOLATION|700)$/i

const BUILTIN_REFUSAL_PATTERNS: readonly RegExp[] = [
  // DeepSeek
  /content\s+exists\s+risk/i,
  // Cursor / proxy gateways
  /request\s+blocked\b/i,
  /blocked\s+under\b.*(?:usage|content|safety|provider|model)\s+(?:guidelines?|polic(?:y|ies)|rules?)/i,
  /(?:usage|content|safety|acceptable\s+use)\s+guidelines?\b/i,
  /unable\s+to\s+complete\s+this\s+request\s+because\s+it\s+was\s+blocked/i,
  /try\s+a\s+less\s+sensitive\s+prompt/i,
  // OpenAI / Azure / Anthropic
  /content[_\s-](?:filter(?:ing|ed)?|management[_\s-]policy|policy[_\s-]violation|moderation|safety)/i,
  /responsibleaipolicyviolation/i,
  /rejected\s+as\s+a\s+result\s+of\s+our\s+safety\s+system/i,
  /violat(?:es?|ing|ion\s+of)\s+(?:our|the)?\s*(?:model\s+provider'?s\s+)?(?:usage|content|safety|acceptable\s+use)\s+(?:polic(?:y|ies)|guidelines?)/i,
  /output\s+blocked\s+by\s+content\s+filtering/i,
  /refused\s+to\s+answer/i,
  /usage\s+polic(?:y|ies)\s+(?:violation|breach)/i,
  // Gemini / Vertex
  /\b(?:PROHIBITED_CONTENT|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|RECITATION|BLOCKLIST|SPII|HARM_CATEGORY)\b/i,
  /blocked\s+by\s+safety/i,
  /safety[_\s-](?:filter|review|settings|policy|block|guidelines?)/i,
  /finishreason["':\s]+safety\b/i,
  // DashScope / gateways
  /data_inspection_failed/i,
  /\b(?:inappropriate|sensitive|prohibited|illegal|unsafe)\s+(?:content|input|output|prompt|words?)\b/i,
  /moderation[_\s-]?(?:block|fail|reject|refus)/i,
  // Chinese moderation/refusal phrasing
  /道德审查|内容审查|内容审核|内容安全|安全审查|敏感内容|敏感词|违规内容|内容不合规|触发风控|安全风控|存在安全风险|存在风险|违背.*(?:安全|伦理|道德|政策)/,
]

/**
 * Decide whether a terminal failure should trigger polling to the next target.
 * Aborts and caller cancellations never fail over.
 * @param failure - terminal failure facts reported by the attempted route.
 * @param settings - current failover settings snapshot.
 * @param signal - caller cancellation signal, when present.
 * @returns `true` when the failure matches configured statuses or error codes.
 */
export function shouldFailover(
  failure: LlmFailure,
  settings: FailoverSettings,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted === true || failure.code === 'ABORTED') return false
  const status = extractHttpStatus(failure)
  if (status !== undefined && settings.triggerStatuses.includes(status)) return true
  if (settings.triggerCodes.includes(failure.code)) return true
  return false
}

/**
 * Check whether one-shot refusal fallback is enabled with a complete provider/model target.
 * @param settings - current failover settings snapshot.
 * @returns `true` when refusal fallback is enabled and names both provider and model.
 */
export function hasRefusalFallback(settings: FailoverSettings): boolean {
  return settings.refusalFallback.enabled
    && settings.refusalFallback.provider.length > 0
    && settings.refusalFallback.model.length > 0
}

/**
 * Decide whether a terminal failure represents a content-safety, moderation, or morality refusal.
 * Aborts and caller cancellations are never classified as refusals.
 * @param failure - terminal failure facts reported by the attempted route.
 * @param settings - current failover settings snapshot carrying custom refusal keywords.
 * @param signal - caller cancellation signal, when present.
 * @returns `true` when the failure indicates a moderation refusal.
 */
export function isContentRefusal(
  failure: LlmFailure,
  settings: FailoverSettings,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted === true || failure.code === 'ABORTED') return false
  if (BUILTIN_REFUSAL_CODE_PATTERN.test(failure.code)) return true
  if (extractHttpStatus(failure) === 451) return true
  const message = failure.message
  if (BUILTIN_REFUSAL_PATTERNS.some(pattern => pattern.test(message))) return true
  if (settings.refusalFallback.customKeywords.length > 0) {
    const haystackMessage = message.toLowerCase()
    const haystackCode = failure.code.toLowerCase()
    for (const rawKeyword of settings.refusalFallback.customKeywords) {
      const keyword = rawKeyword.trim().toLowerCase()
      if (keyword.length > 0 && (haystackMessage.includes(keyword) || haystackCode.includes(keyword))) {
        return true
      }
    }
  }
  return false
}

const CONTEXT_OVERFLOW_CODE_PATTERN = /^(?:CONTEXT_WINDOW_EXCEEDED|CONTEXT_LENGTH_EXCEEDED|MODEL_SWITCH_COMPACTION_FAILED)$/i

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /maximum\s+context\s+length/i,
  /context[_\s-](?:length|window)[_\s-]exceeded/i,
  /prompt\s+is\s+too\s+long/i,
  /input\s+(?:is\s+too\s+long|exceeds\s+(?:the\s+)?(?:maximum|context))/i,
  /exceeds?\s+(?:the\s+)?(?:maximum\s+)?(?:context|token)\s+(?:length|window|limit)/i,
  /too\s+many\s+tokens/i,
  /compaction\s+still\s+above\s+threshold/i,
  /no\s+safe\s+compaction\s+range/i,
]

/**
 * Decide whether a failure indicates that the request exceeded the model's
 * context window or failed model-switch compaction due to context size.
 * @param failure - normalized failure facts from a stream or pre-step hook.
 * @param signal - optional caller cancellation signal.
 * @returns `true` when the failure is a context-window overflow.
 */
export function isContextWindowExceeded(
  failure: LlmFailure,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted === true || failure.code === 'ABORTED') return false
  if (CONTEXT_OVERFLOW_CODE_PATTERN.test(failure.code)) return true
  return CONTEXT_OVERFLOW_PATTERNS.some(pattern => pattern.test(failure.message))
}
