import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { LlmFailoverService } from '../src/index.ts'

interface ScriptedOutcome {
  readonly status?: number
  readonly code?: string
  readonly message?: string
  readonly partialText?: string
  readonly text?: string
}

class FailingOrOkAdapter extends LlmAdapter {
  readonly calls: string[] = []
  private readonly queues = new Map<string, ScriptedOutcome[]>()

  constructor(outcomes: Record<string, ScriptedOutcome | ScriptedOutcome[]>) {
    super()
    for (const [model, entry] of Object.entries(outcomes)) {
      this.queues.set(model, Array.isArray(entry) ? [...entry] : [entry])
    }
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(`${options.provider}/${options.model}`)
    const queue = this.queues.get(options.model)
    const outcome = queue !== undefined && queue.length > 1 ? queue.shift() : queue?.[0]
    if (outcome?.text !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: outcome.text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: outcome.text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (outcome?.partialText !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: outcome.partialText }
    }
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: outcome?.code ?? 'SERVER',
          ...outcome?.status === undefined ? {} : { status: outcome.status },
          message: outcome?.message ?? `failed ${String(outcome?.status ?? 500)}`,
        },
      },
    }
  }
}

const contexts: Context[] = []

afterEach(async () => {
  while (contexts.length > 0) {
    await contexts.pop()?.fiber.dispose()
  }
})

async function createAgentLoopHarness(config: Record<string, unknown>) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(LlmFailoverService, config)
  return ctx
}

describe('AgentLoop failover integration', () => {
  it('completes a turn seamlessly across 429 -> 500 -> 403 -> success on target #4', async () => {
    const ctx = await createAgentLoopHarness({
      enabled: true,
      strategy: 'failover',
      maxTargets: 4,
      triggerStatuses: [429, 500, 403],
      triggerCodes: ['RATE_LIMIT', 'SERVER', 'AUTH'],
      cooldownMs: 30_000,
      autoPullModels: false,
      modelRefreshIntervalMs: 0,
      targets: [
        { id: 't1', provider: 'llm-a', model: 'model-1', enabled: true },
        { id: 't2', provider: 'llm-a', model: 'model-2', enabled: true },
        { id: 't3', provider: 'llm-b', model: 'model-3', enabled: true },
        { id: 't4', provider: 'llm-c', model: 'model-4', enabled: true },
      ],
      refusalFallback: { enabled: false, provider: '', model: '', customKeywords: [] },
    })

    const llmA = new FailingOrOkAdapter({
      'model-1': { status: 429, code: 'RATE_LIMIT' },
      'model-2': { status: 500, code: 'SERVER' },
    })
    const llmB = new FailingOrOkAdapter({
      'model-3': { status: 403, code: 'AUTH' },
    })
    const llmC = new FailingOrOkAdapter({
      'model-4': { text: 'Completed via fallback LLM #4' },
    })
    ctx.llm.registerAdapter(['llm-a'], llmA)
    ctx.llm.registerAdapter(['llm-b'], llmB)
    ctx.llm.registerAdapter(['llm-c'], llmC)

    const sessionId = brandString<SessionId>('failover-integration-session')
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'llm-a', model: 'model-1' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'say hi' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(llmA.calls).toEqual(['llm-a/model-1', 'llm-a/model-2'])
    expect(llmB.calls).toEqual(['llm-b/model-3'])
    expect(llmC.calls).toEqual(['llm-c/model-4'])

    const events = ctx.llmFailover.getStatus().recentEvents
    expect(events).toHaveLength(3)
    expect(events[0]?.toProvider).toBe('llm-c')
    expect(events[0]?.toModel).toBe('model-4')
    expect(events[0]?.succeeded).toBe(true)

    const lastMessage = agent.session.deriveMessages().at(-1)
    expect(lastMessage?.role).toBe('assistant')
    expect(JSON.stringify(lastMessage?.content)).toContain('Completed via fallback LLM #4')
  })

  it('invokes refusal fallback on pre-stream 400 Content Exists Risk and returns to original model next turn', async () => {
    const ctx = await createAgentLoopHarness({
      enabled: true,
      strategy: 'failover',
      maxTargets: 3,
      triggerStatuses: [429, 500, 403],
      triggerCodes: ['RATE_LIMIT', 'SERVER', 'AUTH'],
      cooldownMs: 30_000,
      autoPullModels: false,
      modelRefreshIntervalMs: 0,
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'safe-provider',
        model: 'safe-model',
        customKeywords: [],
      },
    })

    const primary = new FailingOrOkAdapter({
      'main-model': [
        { status: 400, code: 'INVALID_REQUEST', message: 'Content Exists Risk' },
        { text: 'Back on primary model' },
      ],
    })
    const safe = new FailingOrOkAdapter({
      'safe-model': { text: 'Handled once by refusal fallback' },
    })
    ctx.llm.registerAdapter(['primary'], primary)
    ctx.llm.registerAdapter(['safe-provider'], safe)

    const sessionId = brandString<SessionId>('refusal-prestream-session')
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'primary', model: 'main-model' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(JSON.stringify(agent.session.deriveMessages().at(-1)?.content)).toContain('Handled once by refusal fallback')

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'second prompt' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(JSON.stringify(agent.session.deriveMessages().at(-1)?.content)).toContain('Back on primary model')

    expect(primary.calls).toEqual(['primary/main-model', 'primary/main-model'])
    expect(safe.calls).toEqual(['safe-provider/safe-model'])

    const status = ctx.llmFailover.getStatus()
    expect(status.refusalFallbackCount).toBe(1)
    expect(status.recentEvents[0]).toMatchObject({
      fromProvider: 'primary',
      fromModel: 'main-model',
      toProvider: 'safe-provider',
      toModel: 'safe-model',
      succeeded: true,
      trigger: 'refusal',
    })
  })

  it('retracts partial mid-stream CONTENT_REFUSED, retries via refusal fallback, and returns to original model next turn', async () => {
    const ctx = await createAgentLoopHarness({
      enabled: true,
      strategy: 'failover',
      maxTargets: 3,
      triggerStatuses: [429, 500, 403],
      triggerCodes: ['RATE_LIMIT', 'SERVER', 'AUTH'],
      cooldownMs: 30_000,
      autoPullModels: false,
      modelRefreshIntervalMs: 0,
      targets: [],
      refusalFallback: {
        enabled: true,
        provider: 'safe-provider',
        model: 'safe-model',
        customKeywords: [],
      },
    })

    const primary = new FailingOrOkAdapter({
      'main-model': [
        {
          code: 'CONTENT_REFUSED',
          message: 'DeepSeek refused to answer under its content safety review',
          partialText: 'partial refused prefix',
        },
        { text: 'Primary resumed cleanly' },
      ],
    })
    const safe = new FailingOrOkAdapter({
      'safe-model': { text: 'Mid-stream refusal handled cleanly' },
    })
    ctx.llm.registerAdapter(['primary'], primary)
    ctx.llm.registerAdapter(['safe-provider'], safe)

    const sessionId = brandString<SessionId>('refusal-midstream-session')
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'primary', model: 'main-model' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const turn1Text = JSON.stringify(agent.session.deriveMessages().at(-1)?.content)
    expect(turn1Text).toContain('Mid-stream refusal handled cleanly')
    expect(turn1Text).not.toContain('partial refused prefix')

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(JSON.stringify(agent.session.deriveMessages().at(-1)?.content)).toContain('Primary resumed cleanly')

    expect(primary.calls).toEqual(['primary/main-model', 'primary/main-model'])
    expect(safe.calls).toEqual(['safe-provider/safe-model'])

    const status = ctx.llmFailover.getStatus()
    expect(status.refusalFallbackCount).toBe(1)
    expect(status.recentEvents[0]?.trigger).toBe('refusal')
    expect(status.recentEvents[0]?.succeeded).toBe(true)
  })
})
