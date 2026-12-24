import { afterEach, describe, expect, it } from 'vitest'
import { Context, type Volatile } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  createUserMessage,
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import {
  DEFAULT_TRIGGER_CODES,
  DEFAULT_TRIGGER_STATUSES,
  LlmFailoverService,
  type Config,
  type FailoverStrategy,
  type FailoverTargetConfig,
  type RefusalFallbackConfig,
} from '../src/index.ts'

interface MutableVolatile<T> {
  readonly ref: Volatile<T>
  set(next: T): void
}

function mutableVolatile<T>(initial: T): MutableVolatile<T> {
  let value = initial
  const listeners = new Set<(next: T) => void>()
  const ref: Volatile<T> = {
    get: () => value,
    subscribe: (listener: (next: T) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } as Volatile<T>
  return {
    ref,
    set: (next: T) => {
      value = next
      for (const listener of listeners) listener(next)
    },
  }
}

interface ConfigControls {
  readonly config: Config
  readonly enabled: MutableVolatile<boolean>
  readonly strategy: MutableVolatile<FailoverStrategy>
  readonly maxTargets: MutableVolatile<number>
  readonly triggerStatuses: MutableVolatile<number[]>
  readonly triggerCodes: MutableVolatile<string[]>
  readonly cooldownMs: MutableVolatile<number>
  readonly autoPullModels: MutableVolatile<boolean>
  readonly modelRefreshIntervalMs: MutableVolatile<number>
  readonly targets: MutableVolatile<FailoverTargetConfig[]>
  readonly refusalFallback: MutableVolatile<RefusalFallbackConfig>
}

function makeConfig(overrides: {
  enabled?: boolean
  strategy?: FailoverStrategy
  maxTargets?: number
  triggerStatuses?: number[]
  triggerCodes?: string[]
  cooldownMs?: number
  autoPullModels?: boolean
  modelRefreshIntervalMs?: number
  targets?: FailoverTargetConfig[]
  refusalFallback?: RefusalFallbackConfig
} = {}): ConfigControls {
  const enabled = mutableVolatile(overrides.enabled ?? true)
  const strategy = mutableVolatile<FailoverStrategy>(overrides.strategy ?? 'failover')
  const maxTargets = mutableVolatile(overrides.maxTargets ?? 3)
  const triggerStatuses = mutableVolatile([...(overrides.triggerStatuses ?? DEFAULT_TRIGGER_STATUSES)])
  const triggerCodes = mutableVolatile([...(overrides.triggerCodes ?? DEFAULT_TRIGGER_CODES)])
  const cooldownMs = mutableVolatile(overrides.cooldownMs ?? 60_000)
  const autoPullModels = mutableVolatile(overrides.autoPullModels ?? false)
  const modelRefreshIntervalMs = mutableVolatile(overrides.modelRefreshIntervalMs ?? 0)
  const targets = mutableVolatile(overrides.targets ?? [])
  const refusalFallback = mutableVolatile<RefusalFallbackConfig>(overrides.refusalFallback ?? {
    enabled: false,
    provider: '',
    model: '',
    customKeywords: [],
  })
  return {
    config: {
      enabled: enabled.ref,
      strategy: strategy.ref,
      maxTargets: maxTargets.ref,
      triggerStatuses: triggerStatuses.ref,
      triggerCodes: triggerCodes.ref,
      cooldownMs: cooldownMs.ref,
      autoPullModels: autoPullModels.ref,
      modelRefreshIntervalMs: modelRefreshIntervalMs.ref,
      targets: targets.ref,
      refusalFallback: refusalFallback.ref,
    },
    enabled,
    strategy,
    maxTargets,
    triggerStatuses,
    triggerCodes,
    cooldownMs,
    autoPullModels,
    modelRefreshIntervalMs,
    targets,
    refusalFallback,
  }
}

type ScriptHandler = (options: GenerateOptions) => AsyncIterable<StreamChunk>

class RoutingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private readonly handlers = new Map<string, ScriptHandler[]>()
  private readonly reasoningModels = new Map<string, readonly string[]>()

  setModelReasoning(model: string, efforts: readonly string[]): void {
    this.reasoningModels.set(model, efforts)
  }

  queue(model: string, ...handlers: ScriptHandler[]): void {
    const key = model
    const list = this.handlers.get(key) ?? []
    list.push(...handlers)
    this.handlers.set(key, list)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const efforts = this.reasoningModels.get(model)
    if (efforts === undefined) {
      return { provider, id: model, name: model }
    }
    return {
      provider,
      id: model,
      name: model,
      reasoning: {
        efforts: efforts.map(id => ({ id: brandString<ReasoningEffortId>(id), name: id })),
      },
    }
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const list = this.handlers.get(options.model)
    const handler = list?.shift()
    if (handler === undefined) {
      throw new LlmError(`no scripted handler for ${options.provider}/${options.model}`, 'UNKNOWN')
    }
    yield* handler(options)
  }
}

function okText(text: string): ScriptHandler {
  return async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function failStatus(status: number, code: string, message: string, retryAfterMs?: number): ScriptHandler {
  return async function* () {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code,
          status,
          message,
          ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs },
        },
      },
    }
  }
}

function failMessageOnly(code: string, message: string): ScriptHandler {
  return async function* () {
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { code, message } },
    }
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function baseRequest(provider: string, model: string, reasoningEffort?: string): GenerateOptions {
  return {
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(reasoningEffort) },
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
  }
}

const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()
    await ctx?.fiber.dispose()
  }
})

async function createHarness(controls: ConfigControls, nowFn?: () => number) {
  const ctx = new Context()
  activeContexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  class TestFailover extends LlmFailoverService {
    constructor(inner: Context) {
      super(inner, controls.config, {
        autoPullOnStart: false,
        ...nowFn === undefined ? {} : { now: nowFn },
      })
    }
  }
  await ctx.plugin(TestFailover)
  return { ctx, failover: ctx.llmFailover }
}

describe('LlmFailoverService', () => {
  it('switches across different models on the same provider on 429, 500, and 403', async () => {
    const controls = makeConfig({
      maxTargets: 4,
      targets: [
        { id: 't1', provider: 'openai', model: 'gpt-4o', enabled: true },
        { id: 't2', provider: 'openai', model: 'gpt-4.1', enabled: true },
        { id: 't3', provider: 'openai', model: 'gpt-4o-mini', enabled: true },
        { id: 't4', provider: 'openai', model: 'gpt-4o-backup', enabled: true },
      ],
    })
    const { ctx, failover } = await createHarness(controls)
    const adapter = new RoutingAdapter()
    adapter.queue('gpt-4o', failStatus(429, 'UNKNOWN', 'Too many requests'))
    adapter.queue('gpt-4.1', failStatus(500, 'UNKNOWN', 'Internal error'))
    adapter.queue('gpt-4o-mini', failStatus(403, 'UNKNOWN', 'Forbidden key'))
    adapter.queue('gpt-4o-backup', okText('recovered on backup'))
    ctx.llm.registerAdapter(['openai'], adapter)

    const chunks = await collect(ctx.llm.stream(baseRequest('openai', 'gpt-4o')))
    expect(adapter.calls.map(call => `${call.provider}/${call.model}`)).toEqual([
      'openai/gpt-4o',
      'openai/gpt-4.1',
      'openai/gpt-4o-mini',
      'openai/gpt-4o-backup',
    ])
    expect(chunks.some(c => c.type === 'text-delta' && c.text === 'recovered on backup')).toBe(true)
    const status = failover.getStatus()
    expect(status.recentEvents).toHaveLength(3)
    expect(status.recentEvents[0]?.succeeded).toBe(true)
    expect(status.recentEvents[0]?.toModel).toBe('gpt-4o-backup')
  })

  it('switches across different providers and parses HTTP status from error text', async () => {
    const controls = makeConfig({
      maxTargets: 3,
      targets: [
        { id: 'p1', provider: 'deepseek-official', model: 'deepseek-chat', enabled: true },
        { id: 'p2', provider: 'anthropic', model: 'claude-sonnet', enabled: true },
        { id: 'p3', provider: 'gemini', model: 'gemini-2.5-pro', enabled: true },
      ],
    })
    const { ctx } = await createHarness(controls)
    const deepseek = new RoutingAdapter()
    const anthropic = new RoutingAdapter()
    const gemini = new RoutingAdapter()
    deepseek.queue('deepseek-chat', failMessageOnly('PI_AI_ERROR', '502 Bad Gateway'))
    anthropic.queue('claude-sonnet', failMessageOnly('PI_AI_ERROR', 'HTTP 429 rate limited'))
    gemini.queue('gemini-2.5-pro', okText('from gemini'))
    ctx.llm.registerAdapter(['deepseek-official'], deepseek)
    ctx.llm.registerAdapter(['anthropic'], anthropic)
    ctx.llm.registerAdapter(['gemini'], gemini)

    const chunks = await collect(ctx.llm.stream(baseRequest('deepseek-official', 'deepseek-chat')))
    expect(deepseek.calls).toHaveLength(1)
    expect(anthropic.calls).toHaveLength(1)
    expect(gemini.calls).toHaveLength(1)
    expect(chunks.some(c => c.type === 'text-delta' && c.text === 'from gemini')).toBe(true)
  })

  it('respects maxTargets limit when more targets are configured', async () => {
    const controls = makeConfig({
      maxTargets: 2,
      targets: [
        { id: 's1', provider: 'p1', model: 'm1', enabled: true },
        { id: 's2', provider: 'p2', model: 'm2', enabled: true },
        { id: 's3', provider: 'p3', model: 'm3', enabled: true },
        { id: 's4', provider: 'p4', model: 'm4', enabled: true },
      ],
    })
    const { ctx, failover } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    const p3 = new RoutingAdapter()
    const p4 = new RoutingAdapter()
    p1.queue('m1', failStatus(429, 'RATE_LIMIT', 'limit'))
    p2.queue('m2', failStatus(500, 'SERVER', 'down'))
    p3.queue('m3', okText('should not run'))
    p4.queue('m4', okText('should not run'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)
    ctx.llm.registerAdapter(['p3'], p3)
    ctx.llm.registerAdapter(['p4'], p4)

    const chunks = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(p1.calls).toHaveLength(1)
    expect(p2.calls).toHaveLength(1)
    expect(p3.calls).toHaveLength(0)
    expect(p4.calls).toHaveLength(0)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    const health = failover.getStatus().targets
    expect(health.map(item => item.activeInPool)).toEqual([true, true, false, false])

    // Live volatile update raises maxTargets without restart.
    controls.maxTargets.set(3)
    const chunksAfter = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(p3.calls).toHaveLength(1)
    expect(chunksAfter.some(c => c.type === 'text-delta' && c.text === 'should not run')).toBe(true)
  })

  it('rotates targets in round-robin mode and skips cooling-down targets until expiry or reset', async () => {
    const now = 1_000
    const controls = makeConfig({
      strategy: 'round-robin',
      maxTargets: 3,
      cooldownMs: 10_000,
      targets: [
        { id: 'r1', provider: 'p1', model: 'm1', enabled: true },
        { id: 'r2', provider: 'p2', model: 'm2', enabled: true },
        { id: 'r3', provider: 'p3', model: 'm3', enabled: true },
      ],
    })
    const { ctx, failover } = await createHarness(controls, () => now)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    const p3 = new RoutingAdapter()
    p1.queue('m1', failStatus(429, 'RATE_LIMIT', 'rate limit', 25_000), okText('p1-recovered'))
    p2.queue('m2', okText('p2-a'), okText('p2-b'))
    p3.queue('m3', okText('p3-a'), okText('p3-b'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)
    ctx.llm.registerAdapter(['p3'], p3)

    // First call hits p1 (fails with Retry-After 25s -> cooldownUntil = 26_000) and fails over to p2.
    await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(failover.getStatus().targets[0]?.cooldownUntil).toBe(26_000)

    // Next calls skip cooling-down p1.
    const second = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(second.some(c => c.type === 'text-delta' && c.text === 'p2-b')).toBe(true)
    expect(p1.calls).toHaveLength(1)

    // Resetting health clears cooldown immediately.
    failover.resetHealth('r1')
    expect(failover.getStatus().targets[0]?.healthy).toBe(true)
  })

  it('strips unsupported reasoningEffort when failing over to a model without reasoning support', async () => {
    const controls = makeConfig({
      maxTargets: 2,
      targets: [
        { id: 'a1', provider: 'p1', model: 'thinking-model', enabled: true },
        { id: 'a2', provider: 'p2', model: 'plain-model', enabled: true },
      ],
    })
    const { ctx } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    p1.setModelReasoning('thinking-model', ['high', 'low'])
    p1.queue('thinking-model', failStatus(503, 'SERVER', 'overloaded'))
    p2.queue('plain-model', okText('plain ok'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)

    const chunks = await collect(ctx.llm.stream(baseRequest('p1', 'thinking-model', 'high')))
    expect(p2.calls[0]?.reasoningEffort).toBeUndefined()
    expect(chunks.some(c => c.type === 'text-delta' && c.text === 'plain ok')).toBe(true)
  })

  it('does not fail over on non-trigger 400 errors, aborts, or after output chunks were emitted', async () => {
    const controls = makeConfig({
      maxTargets: 2,
      targets: [
        { id: 'n1', provider: 'p1', model: 'm1', enabled: true },
        { id: 'n2', provider: 'p2', model: 'm2', enabled: true },
      ],
    })
    const { ctx } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    p1.queue(
      'm1',
      failStatus(400, 'INVALID_REQUEST', 'bad request'),
      async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 500, message: 'boom' } } }
      },
    )
    p2.queue('m2', okText('should not be used'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)

    const invalidChunks = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(invalidChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { status: 400 } } })
    expect(p2.calls).toHaveLength(0)

    const midStreamChunks = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(midStreamChunks.some(c => c.type === 'text-delta' && c.text === 'partial')).toBe(true)
    expect(midStreamChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { status: 500 } } })
    expect(p2.calls).toHaveLength(0)

    const controller = new AbortController()
    controller.abort()
    p1.queue('m1', failStatus(429, 'RATE_LIMIT', 'aborted'))
    const abortedChunks = await collect(ctx.llm.stream({ ...baseRequest('p1', 'm1'), signal: controller.signal }))
    expect(abortedChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(p2.calls).toHaveLength(0)
  })

  it('invokes refusal fallback once on CONTENT_REFUSED, 400 Content Exists Risk, 451, or custom keyword even with empty targets', async () => {
    const controls = makeConfig({
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'safe',
        model: 'safe-m',
        customKeywords: ['道德拦截'],
      },
    })
    const { ctx, failover } = await createHarness(controls)
    const primary = new RoutingAdapter()
    const safe = new RoutingAdapter()
    primary.queue(
      'm1',
      failStatus(400, 'INVALID_REQUEST', 'Content Exists Risk'),
      okText('primary ok 1'),
      failMessageOnly('CONTENT_REFUSED', 'DeepSeek refused to answer under its content safety review'),
      failStatus(451, 'HTTP_451', 'Unavailable For Legal Reasons'),
      failStatus(400, 'INVALID_REQUEST', '触发自定义道德拦截规则'),
      okText('primary ok 2'),
    )
    safe.queue(
      'safe-m',
      okText('fallback-1'),
      okText('fallback-2'),
      okText('fallback-3'),
      okText('fallback-4'),
    )
    ctx.llm.registerAdapter(['primary'], primary)
    ctx.llm.registerAdapter(['safe'], safe)

    const r1 = await collect(ctx.llm.stream(baseRequest('primary', 'm1')))
    expect(r1.some(c => c.type === 'text-delta' && c.text === 'fallback-1')).toBe(true)

    const r2 = await collect(ctx.llm.stream(baseRequest('primary', 'm1')))
    expect(r2.some(c => c.type === 'text-delta' && c.text === 'primary ok 1')).toBe(true)

    const r3 = await collect(ctx.llm.stream(baseRequest('primary', 'm1')))
    expect(r3.some(c => c.type === 'text-delta' && c.text === 'fallback-2')).toBe(true)

    const r4 = await collect(ctx.llm.stream(baseRequest('primary', 'm1')))
    expect(r4.some(c => c.type === 'text-delta' && c.text === 'fallback-3')).toBe(true)

    const r5 = await collect(ctx.llm.stream(baseRequest('primary', 'm1')))
    expect(r5.some(c => c.type === 'text-delta' && c.text === 'fallback-4')).toBe(true)

    const r6 = await collect(ctx.llm.stream(baseRequest('primary', 'm1')))
    expect(r6.some(c => c.type === 'text-delta' && c.text === 'primary ok 2')).toBe(true)

    const status = failover.getStatus()
    expect(status.refusalFallbackCount).toBe(4)
    expect(status.recentEvents).toHaveLength(4)
    expect(status.recentEvents.every(event => event.trigger === 'refusal' && event.succeeded)).toBe(true)
  })

  it('prefers refusal fallback over failover without cooling down the original model and strips foreign replayState', async () => {
    const controls = makeConfig({
      maxTargets: 2,
      targets: [
        { id: 't1', provider: 'p1', model: 'm1', enabled: true },
        { id: 't2', provider: 'p2', model: 'm2', enabled: true },
      ],
      refusalFallback: {
        enabled: true,
        provider: 'safe',
        model: 'safe-m',
        customKeywords: [],
      },
    })
    const { ctx, failover } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    const safe = new RoutingAdapter()
    p1.queue(
      'm1',
      failStatus(403, 'AUTH', 'blocked by content_policy_violation'),
      okText('p1 still healthy'),
    )
    p2.queue('m2', okText('backup should not be called'))
    safe.queue('safe-m', async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'safe reply' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'safe reply' } }
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: { response: { protocol: 'opaque-test', token: 'abc' } },
      }
    })
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)
    ctx.llm.registerAdapter(['safe'], safe)

    const first = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(first.some(c => c.type === 'text-delta' && c.text === 'safe reply')).toBe(true)
    const finish = first.at(-1)
    expect(finish?.type).toBe('finish')
    if (finish?.type === 'finish') {
      expect(finish.replayState).toBeUndefined()
    }
    expect(p2.calls).toHaveLength(0)
    expect(failover.getStatus().targets[0]?.healthy).toBe(true)

    const second = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(second.some(c => c.type === 'text-delta' && c.text === 'p1 still healthy')).toBe(true)
  })

  it('rewinds round-robin cursor on refusal so the next call returns to the original slot', async () => {
    const controls = makeConfig({
      strategy: 'round-robin',
      maxTargets: 2,
      targets: [
        { id: 'rr1', provider: 'p1', model: 'm1', enabled: true },
        { id: 'rr2', provider: 'p2', model: 'm2', enabled: true },
      ],
      refusalFallback: {
        enabled: true,
        provider: 'safe',
        model: 'safe-m',
        customKeywords: [],
      },
    })
    const { ctx, failover } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    const safe = new RoutingAdapter()
    p1.queue(
      'm1',
      failMessageOnly('CONTENT_REFUSED', 'refused'),
      okText('p1 resumed'),
    )
    p2.queue('m2', okText('p2 ok'))
    safe.queue('safe-m', okText('safe once'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)
    ctx.llm.registerAdapter(['safe'], safe)

    const first = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(first.some(c => c.type === 'text-delta' && c.text === 'safe once')).toBe(true)
    expect(failover.getStatus().activeCursor).toBe(0)

    const second = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(second.some(c => c.type === 'text-delta' && c.text === 'p1 resumed')).toBe(true)
    expect(p2.calls).toHaveLength(0)
  })

  it('guards against self-loop when refusal fallback matches the refusing model or itself fails', async () => {
    const controls = makeConfig({
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'p1',
        model: 'm1',
        customKeywords: [],
      },
    })
    const { ctx, failover } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const safe = new RoutingAdapter()
    p1.queue('m1', failMessageOnly('CONTENT_REFUSED', 'self refused'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['safe'], safe)

    const selfResult = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(selfResult.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED' } } })
    expect(p1.calls).toHaveLength(1)
    expect(failover.getStatus().refusalFallbackCount).toBe(0)

    controls.refusalFallback.set({
      enabled: true,
      provider: 'safe',
      model: 'safe-m',
      customKeywords: [],
    })
    p1.queue('m1', failMessageOnly('CONTENT_REFUSED', 'refused again'))
    safe.queue('safe-m', failStatus(500, 'SERVER', 'fallback down'))

    const failedFallback = await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    expect(failedFallback.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { status: 500 } } })
    expect(safe.calls).toHaveLength(1)
    expect(failover.getStatus().refusalFallbackCount).toBe(0)
    expect(failover.getStatus().recentEvents[0]).toMatchObject({
      trigger: 'refusal',
      succeeded: false,
      toProvider: 'safe',
      toModel: 'safe-m',
    })
  })

  it('handles legacy DSH 0.3.0-rc.4 agent/request-error mid-stream refusals once per step and returns to original model', async () => {
    const controls = makeConfig({
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'safe',
        model: 'safe-m',
        customKeywords: [],
      },
    })
    const ctx = new Context()
    activeContexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    class TestFailover extends LlmFailoverService {
      constructor(inner: Context) {
        super(inner, controls.config, { autoPullOnStart: false })
      }
    }
    await ctx.plugin(TestFailover)
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    const primary = new RoutingAdapter()
    const safe = new RoutingAdapter()
    primary.queue(
      'm1',
      async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: 'refused mid-stream' } } }
      },
      okText('back on primary'),
    )
    safe.queue('safe-m', okText('recovered via legacy event'))
    ctx.llm.registerAdapter(['primary'], primary)
    ctx.llm.registerAdapter(['safe'], safe)

    const controller = new AbortController()
    const first = await collect(ctx.llm.stream({ ...baseRequest('primary', 'm1'), signal: controller.signal }))
    expect(first.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED' } } })

    const legacyPayload = {
      agent: {
        session: { id: 'legacy-rc4-session' },
        model: { current: () => ({ provider: 'primary', model: 'm1' }) },
      },
      turn: 1,
      step: 1,
      provider: 'primary',
      failure: { code: 'CONTENT_REFUSED', message: 'refused mid-stream' },
      retryPolicy: undefined,
      signal: controller.signal,
    }
    const action = await ctx.waterfall('agent/request-error', legacyPayload, () => Promise.resolve(undefined))
    expect(action).toEqual({ kind: 'retry' })

    // Second legacy error for the same step must not retry again.
    const secondAction = await ctx.waterfall('agent/request-error', legacyPayload, () => Promise.resolve(undefined))
    expect(secondAction).toBeUndefined()

    // Retried stream on the same signal routes to refusalFallback.
    const retried = await collect(ctx.llm.stream({ ...baseRequest('primary', 'm1'), signal: controller.signal }))
    expect(retried.some(c => c.type === 'text-delta' && c.text === 'recovered via legacy event')).toBe(true)

    // Subsequent request returns to the original model.
    const nextTurn = await collect(ctx.llm.stream(baseRequest('primary', 'm1')))
    expect(nextTurn.some(c => c.type === 'text-delta' && c.text === 'back on primary')).toBe(true)
    expect(ctx.llmFailover.getStatus().refusalFallbackCount).toBe(1)
  })

  it('tracks model calls, failover switches, upstream error reasons, and resetStats without clearing cooldowns', async () => {
    let now = 5_000
    const controls = makeConfig({
      maxTargets: 4,
      cooldownMs: 30_000,
      targets: [
        { id: 't1', provider: 'openai', model: 'gpt-4o', enabled: true },
        { id: 't2', provider: 'openai', model: 'gpt-4.1', enabled: true },
        { id: 't3', provider: 'openai', model: 'gpt-4o-mini', enabled: true },
        { id: 't4', provider: 'openai', model: 'gpt-4o-backup', enabled: true },
      ],
    })
    const { ctx, failover } = await createHarness(controls, () => now)
    const adapter = new RoutingAdapter()
    adapter.queue('gpt-4o', failStatus(429, 'RATE_LIMIT', 'Too many requests'))
    adapter.queue('gpt-4.1', failStatus(500, 'SERVER', 'Upstream crash'))
    adapter.queue('gpt-4o-mini', failStatus(403, 'AUTH', 'Forbidden key'))
    adapter.queue('gpt-4o-backup', okText('ok from backup'))
    ctx.llm.registerAdapter(['openai'], adapter)

    await collect(ctx.llm.stream(baseRequest('openai', 'gpt-4o')))
    const { stats } = failover.getStatus()
    expect(stats.startedAt).toBe(5_000)
    expect(stats.totalRequests).toBe(1)
    expect(stats.totalModelCalls).toBe(4)
    expect(stats.totalSuccessCalls).toBe(1)
    expect(stats.totalUpstreamErrors).toBe(3)
    expect(stats.totalFailoverSwitches).toBe(3)
    expect(stats.successfulFailoverSwitches).toBe(1)
    expect(stats.failedFailoverSwitches).toBe(2)
    expect(stats.totalRoundRobinRotations).toBe(0)
    expect(stats.totalRefusalFallbacks).toBe(0)
    expect(stats.modelCalls.map(item => `${item.model}:${String(item.totalCalls)}:${String(item.failoverInCount)}:${String(item.successCalls)}`)).toEqual([
      'gpt-4o:1:0:0',
      'gpt-4.1:1:1:0',
      'gpt-4o-mini:1:1:0',
      'gpt-4o-backup:1:1:1',
    ])
    expect(stats.errorReasons.map(item => `${item.kind}:${String(item.status)}:${item.code}:${String(item.count)}`).sort()).toEqual([
      'failover:403:AUTH:1',
      'failover:429:RATE_LIMIT:1',
      'failover:500:SERVER:1',
    ])

    // resetStats clears stats and recentEvents but preserves cooldowns.
    now = 6_000
    const afterReset = failover.resetStats()
    expect(afterReset.stats.startedAt).toBe(6_000)
    expect(afterReset.stats.totalRequests).toBe(0)
    expect(afterReset.stats.totalModelCalls).toBe(0)
    expect(afterReset.stats.modelCalls).toEqual([])
    expect(afterReset.stats.errorReasons).toEqual([])
    expect(afterReset.recentEvents).toEqual([])
    expect(afterReset.targets[0]?.healthy).toBe(false)
    expect(afterReset.targets[0]?.cooldownUntil).toBe(35_000)
  })

  it('tracks round-robin rotations, refusal fallbacks, and passthrough calls/errors', async () => {
    const controls = makeConfig({
      strategy: 'round-robin',
      maxTargets: 2,
      targets: [
        { id: 'rr1', provider: 'p1', model: 'm1', enabled: true },
        { id: 'rr2', provider: 'p2', model: 'm2', enabled: true },
      ],
      refusalFallback: {
        enabled: true,
        provider: 'safe',
        model: 'safe-m',
        customKeywords: [],
      },
    })
    const { ctx, failover } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    const safe = new RoutingAdapter()
    p1.queue('m1', okText('p1 ok'), failMessageOnly('CONTENT_REFUSED', 'blocked'))
    p2.queue('m2', okText('p2 rotated ok'))
    safe.queue('safe-m', okText('safe reply'), failStatus(500, 'SERVER', 'safe down'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)
    ctx.llm.registerAdapter(['safe'], safe)

    // Request 1 hits p1/m1 (cursor 0 -> 1).
    await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    // Request 2 requests p1/m1 but round-robin rotates to p2/m2 (cursor 1 -> 0).
    await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    // Request 3 hits p1/m1, refuses, invokes safe/safe-m (succeeds).
    await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    // Request 4 hits p1/m1, refuses again, safe/safe-m fails 500.
    p1.queue('m1', failMessageOnly('CONTENT_REFUSED', 'blocked again'))
    await collect(ctx.llm.stream(baseRequest('p1', 'm1')))

    const afterRr = failover.getStatus().stats
    expect(afterRr.totalRequests).toBe(4)
    expect(afterRr.totalRoundRobinRotations).toBe(1)
    expect(afterRr.totalRefusalFallbacks).toBe(2)
    expect(afterRr.successfulRefusalFallbacks).toBe(1)
    expect(afterRr.failedRefusalFallbacks).toBe(1)
    expect(afterRr.errorReasons.find(r => r.kind === 'refusal' && r.code === 'CONTENT_REFUSED')?.count).toBe(2)
    expect(afterRr.errorReasons.find(r => r.kind === 'other' && r.status === 500)?.count).toBe(1)
    expect(afterRr.modelCalls.find(m => m.model === 'safe-m')).toMatchObject({
      totalCalls: 2,
      successCalls: 1,
      errorCalls: 1,
      refusalFallbackInCount: 2,
    })

    // Passthrough path (empty targets, refusal disabled) still records calls and errors.
    controls.targets.set([])
    controls.refusalFallback.set({ enabled: false, provider: '', model: '', customKeywords: [] })
    p1.queue('m1', okText('pass ok'), failStatus(400, 'INVALID_REQUEST', 'bad payload'))
    await collect(ctx.llm.stream(baseRequest('p1', 'm1')))
    await collect(ctx.llm.stream(baseRequest('p1', 'm1')))

    const afterPass = failover.getStatus().stats
    expect(afterPass.totalRequests).toBe(6)
    expect(afterPass.modelCalls.find(m => m.model === 'm1')).toMatchObject({
      totalCalls: 5,
      successCalls: 2,
      errorCalls: 1,
      refusalCalls: 2,
    })
    expect(afterPass.errorReasons.find(r => r.kind === 'other' && r.status === 400 && r.code === 'INVALID_REQUEST')?.count).toBe(1)
  })

  it('triggers refusal fallback on Cursor 700 Request blocked / usage guidelines after pre-content block-start & empty delta', async () => {
    const controls = makeConfig({
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'backup',
        model: 'deepseek-chat',
        customKeywords: [],
      },
    })
    const { ctx, failover } = await createHarness(controls)
    const cursor = new RoutingAdapter()
    const backup = new RoutingAdapter()
    const cursorErrorMsg = "700: Cursor: Request blocked: We are unable to complete this request because it was blocked under the model provider's usage guidelines. Try a less sensitive prompt. (HTTP 400) (HTTP 400)"
    const cursorUsageGuidelinesOnly = "700: Cursor: Request blocked: We are unable to complete this request because it was blocked under the model provider's usage guidelines. (HTTP 400)"

    cursor.queue(
      'auto',
      async function* () {
        // Pre-content chunks that should NOT block inline refusal fallback.
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'BAD_REQUEST', status: 400, message: cursorErrorMsg } } }
      },
      async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'BAD_REQUEST', status: 400, message: cursorUsageGuidelinesOnly } } }
      },
      okText('back on cursor'),
    )
    backup.queue('deepseek-chat', okText('recovered 1'), okText('recovered 2'))
    ctx.llm.registerAdapter(['cursor'], cursor)
    ctx.llm.registerAdapter(['backup'], backup)

    const first = await collect(ctx.llm.stream(baseRequest('cursor', 'auto')))
    expect(first.some(c => c.type === 'text-delta' && c.text === 'recovered 1')).toBe(true)
    expect(first.filter(c => c.type === 'block-start')).toHaveLength(1)

    const second = await collect(ctx.llm.stream(baseRequest('cursor', 'auto')))
    expect(second.some(c => c.type === 'text-delta' && c.text === 'recovered 2')).toBe(true)

    // Subsequent turn returns to original Cursor model.
    const third = await collect(ctx.llm.stream(baseRequest('cursor', 'auto')))
    expect(third.some(c => c.type === 'text-delta' && c.text === 'back on cursor')).toBe(true)
    expect(failover.getStatus().refusalFallbackCount).toBe(2)
  })

  it('catches directly thrown refusal errors from downstream llm/stream middleware and switches to refusalFallback', async () => {
    const controls = makeConfig({
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'backup',
        model: 'deepseek-chat',
        customKeywords: [],
      },
    })
    const { ctx, failover } = await createHarness(controls)
    const backup = new RoutingAdapter()
    backup.queue('deepseek-chat', okText('recovered from thrown error'))
    ctx.llm.registerAdapter(['backup'], backup)

    // Simulate a downstream middleware or adapter throwing directly instead of yielding finish(error).
    ctx.on('llm/stream', (options, next) => {
      if (options.provider === 'cursor') {
        return (async function* () {
          throw new Error("700: Cursor: Request blocked: We are unable to complete this request because it was blocked under the model provider's usage guidelines. (HTTP 400)")
        })()
      }
      return next()
    })

    const chunks = await collect(ctx.llm.stream(baseRequest('cursor', 'auto')))
    expect(chunks.some(c => c.type === 'text-delta' && c.text === 'recovered from thrown error')).toBe(true)
    expect(failover.getStatus().refusalFallbackCount).toBe(1)
  })

  it('recovers mid-stream refusal by sessionId even when the retry uses a fresh AbortSignal', async () => {
    const controls = makeConfig({
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'backup',
        model: 'deepseek-chat',
        customKeywords: [],
      },
    })
    const ctx = new Context()
    activeContexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    class TestFailover extends LlmFailoverService {
      constructor(inner: Context) {
        super(inner, controls.config, { autoPullOnStart: false })
      }
    }
    await ctx.plugin(TestFailover)
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    const cursor = new RoutingAdapter()
    const backup = new RoutingAdapter()
    const refusalMsg = "700: Cursor: Request blocked: We are unable to complete this request because it was blocked under the model provider's usage guidelines. Try a less sensitive prompt. (HTTP 400)"
    cursor.queue(
      'auto',
      async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial output' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'BAD_REQUEST', status: 400, message: refusalMsg } } }
      },
    )
    backup.queue('deepseek-chat', okText('recovered via sessionId'))
    ctx.llm.registerAdapter(['cursor'], cursor)
    ctx.llm.registerAdapter(['backup'], backup)

    const sessionId = 'sess-cursor-refusal' as unknown as GenerateOptions['sessionId']
    const sig1 = new AbortController().signal
    const first = await collect(ctx.llm.stream({ ...baseRequest('cursor', 'auto'), sessionId, signal: sig1 }))
    expect(first.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })

    const action = await ctx.waterfall('agent/request-error', {
      agent: {
        session: { id: 'sess-cursor-refusal' },
        model: { current: () => ({ provider: 'cursor', model: 'auto' }) },
      },
      turn: 1,
      step: 1,
      provider: 'cursor',
      failure: { code: 'BAD_REQUEST', status: 400, message: refusalMsg },
      retryPolicy: undefined,
      signal: sig1,
    }, () => Promise.resolve(undefined))
    expect(action).toEqual({ kind: 'retry' })

    // Retry arrives with a brand new AbortSignal on the same sessionId.
    const sig2 = new AbortController().signal
    const retried = await collect(ctx.llm.stream({ ...baseRequest('cursor', 'auto'), sessionId, signal: sig2 }))
    expect(retried.some(c => c.type === 'text-delta' && c.text === 'recovered via sessionId')).toBe(true)
    expect(ctx.llmFailover.getStatus().refusalFallbackCount).toBe(1)
  })

  it('runs aggressive context-overflow compaction before compaction-basic on model switch when over 65536 threshold', async () => {
    const controls = makeConfig({
      targets: [],
    })
    const ctx = new Context()
    activeContexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)

    let currentTokens = 147_218
    let pruneCalls = 0
    let overflowCompactCalls = 0
    ctx.provide('tokenMeter' as never, {
      measure: () => ({ totalTokens: currentTokens }),
    } as never)
    ctx.provide('toolResultPruner' as never, {
      pruneSession: () => {
        pruneCalls += 1
        currentTokens = 110_000
      },
    } as never)
    ctx.provide('compaction' as never, {
      compactIfNeeded: async (_agent: unknown, trigger: string) => {
        if (trigger === 'context-overflow') {
          overflowCompactCalls += 1
          currentTokens = 12_000
        }
        return null
      },
    } as never)

    // Register a downstream listener simulating compaction-basic's strict 65536 switch check.
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (currentTokens >= 65_536) {
        throw new Error(`context compaction failed: compaction still above threshold (${currentTokens} estimated tokens >= threshold 65536)`)
      }
      return next()
    })

    // Load failover AFTER compaction-basic to prove prepend:true wraps outside it.
    class TestFailover extends LlmFailoverService {
      constructor(inner: Context) {
        super(inner, controls.config, { autoPullOnStart: false })
      }
    }
    await ctx.plugin(TestFailover)
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    class SizedAdapter extends RoutingAdapter {
      override async resolveModel(provider: string, model: string) {
        return {
          provider,
          id: model,
          name: model,
          context: { contextWindow: 131_072 },
        }
      }
    }
    ctx.llm.registerAdapter(['small'], new SizedAdapter())

    const signal = new AbortController().signal
    const decision = await ctx.waterfall('agent/pre-step', {
      agent: {
        session: {
          id: 'sess-switch-compact',
          requestHeader: () => ({ config: { provider: 'big', model: 'm-200k' } }),
        },
      } as never,
      messages: [],
      turn: 2,
      step: 1,
      signal,
      modelSelection: { provider: 'small', model: 'm-128k' },
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [] }))

    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(pruneCalls).toBe(1)
    expect(overflowCompactCalls).toBe(1)
    expect(currentTokens).toBe(12_000)
  })

  it('catches MODEL_SWITCH_COMPACTION_FAILED and automatically routes step to largest-context healthy pool model', async () => {
    const controls = makeConfig({
      targets: [
        { id: 't-small', provider: 'small', model: 'm-128k', enabled: true },
        { id: 't-big', provider: 'big', model: 'm-1m', enabled: true },
      ],
    })
    const ctx = new Context()
    activeContexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)

    // Remaining tokens stay 147218 even after compaction (e.g. huge fixed prompt/tools).
    ctx.provide('tokenMeter' as never, {
      measure: () => ({ totalTokens: 147_218 }),
    } as never)

    ctx.on('agent/pre-step', async () => {
      const err = new Error('Cannot switch to small/m-128k: context compaction failed: compaction still above threshold after 2 compaction attempts (147218 estimated tokens >= threshold 65536).')
      Object.assign(err, { code: 'MODEL_SWITCH_COMPACTION_FAILED' })
      throw err
    })

    class TestFailover extends LlmFailoverService {
      constructor(inner: Context) {
        super(inner, controls.config, { autoPullOnStart: false })
      }
    }
    await ctx.plugin(TestFailover)
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    class WindowAdapter extends RoutingAdapter {
      constructor(private readonly windowSize: number) { super() }
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, context: { contextWindow: this.windowSize } }
      }
    }
    const small = new WindowAdapter(131_072)
    const big = new WindowAdapter(1_000_000)
    big.queue('m-1m', okText('handled by 1M model'))
    ctx.llm.registerAdapter(['small'], small)
    ctx.llm.registerAdapter(['big'], big)

    const signal = new AbortController().signal
    const sessionId = 'sess-auto-larger' as unknown as GenerateOptions['sessionId']
    const decision = await ctx.waterfall('agent/pre-step', {
      agent: {
        session: {
          id: 'sess-auto-larger',
          requestHeader: () => ({ config: { provider: 'prev', model: 'prev-m' } }),
        },
      } as never,
      messages: [],
      turn: 3,
      step: 1,
      signal,
      modelSelection: { provider: 'small', model: 'm-128k' },
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [] }))

    expect(decision).toEqual({ kind: 'enter', messages: [] })

    const chunks = await collect(ctx.llm.stream({ ...baseRequest('small', 'm-128k'), sessionId, signal }))
    expect(chunks.some(c => c.type === 'text-delta' && c.text === 'handled by 1M model')).toBe(true)
    expect(big.calls).toHaveLength(1)
    expect(small.calls).toHaveLength(0)
  })

  it('fails over automatically to next pool target on upstream CONTEXT_WINDOW_EXCEEDED', async () => {
    const controls = makeConfig({
      targets: [
        { id: 't1', provider: 'p1', model: 'm-small', enabled: true },
        { id: 't2', provider: 'p2', model: 'm-large', enabled: true },
      ],
    })
    const { ctx } = await createHarness(controls)
    const p1 = new RoutingAdapter()
    const p2 = new RoutingAdapter()
    p1.queue('m-small', failStatus(400, 'CONTEXT_WINDOW_EXCEEDED', 'maximum context length exceeded'))
    p2.queue('m-large', okText('recovered on large window'))
    ctx.llm.registerAdapter(['p1'], p1)
    ctx.llm.registerAdapter(['p2'], p2)

    const chunks = await collect(ctx.llm.stream(baseRequest('p1', 'm-small')))
    expect(chunks.some(c => c.type === 'text-delta' && c.text === 'recovered on large window')).toBe(true)
    expect(p1.calls).toHaveLength(1)
    expect(p2.calls).toHaveLength(1)
  })
})


