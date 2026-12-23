import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type LlmModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildListingUrl, parseUpstreamModelsPayload, UpstreamModelPuller } from '../src/upstream-puller.ts'

class CatalogAdapter extends LlmAdapter {
  constructor(private readonly models: readonly LlmModelInfo[]) {
    super()
  }

  override async listModels(): Promise<readonly LlmModelInfo[]> {
    return this.models
  }

  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

async function startMockServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  })
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${String(address.port)}`
}

describe('UpstreamModelPuller', () => {
  it('constructs proper listing URLs per protocol', () => {
    expect(buildListingUrl('https://api.openai.com/v1/', 'openai')).toBe('https://api.openai.com/v1/models')
    expect(buildListingUrl('https://api.anthropic.com', 'anthropic')).toBe('https://api.anthropic.com/v1/models?limit=1000')
    expect(buildListingUrl('https://api.anthropic.com/v1', 'anthropic')).toBe('https://api.anthropic.com/v1/models?limit=1000')
    expect(buildListingUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000')
    expect(buildListingUrl('https://api.deepseek.com/anthropic', 'deepseek')).toBe('https://api.deepseek.com/models')
  })

  it('parses OpenAI, Gemini, enriched map, and bare array model payloads', () => {
    expect(parseUpstreamModelsPayload({
      data: [{ id: 'gpt-4o', context_length: 128000, max_output_tokens: 16384 }],
    }, 'openai')).toEqual([
      { id: 'gpt-4o', name: 'gpt-4o', contextWindow: 128000, maxTokens: 16384 },
    ])

    expect(parseUpstreamModelsPayload({
      models: [
        {
          name: 'models/gemini-2.5-pro',
          displayName: 'Gemini 2.5 Pro',
          inputTokenLimit: 1000000,
          outputTokenLimit: 65536,
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/text-embedding-004',
          supportedGenerationMethods: ['embedContent'],
        },
      ],
    }, 'gemini')).toEqual([
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1000000, maxTokens: 65536 },
    ])

    expect(parseUpstreamModelsPayload({
      models: {
        'claude-sonnet-4': { display_name: 'Claude Sonnet 4', limit: { context: 200000, output: 8192 } },
      },
    }, 'openai')).toEqual([
      { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', contextWindow: 200000, maxTokens: 8192 },
    ])
  })

  it('pulls OpenAI-compatible and Anthropic upstream endpoints over real HTTP with auth headers', async () => {
    const seenHeaders: Record<string, string | string[] | undefined> = {}
    const openaiBase = await startMockServer((req, res) => {
      seenHeaders.openaiAuth = req.headers.authorization
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'upstream-a' }, { id: 'upstream-b', display_name: 'Upstream B' }] }))
    })
    const anthropicBase = await startMockServer((req, res) => {
      seenHeaders.anthropicKey = req.headers['x-api-key']
      seenHeaders.anthropicVersion = req.headers['anthropic-version']
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'claude-opus-4' }] }))
    })

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    cleanups.push(async () => { await ctx.fiber.dispose() })

    ctx.llm.registerAdapter(['openai'], new CatalogAdapter([
      { provider: 'openai', id: 'upstream-a', name: 'Catalog A' },
    ]))
    ctx.llm.registerAdapter(['anthropic'], new CatalogAdapter([]))
    ctx.llm.registerConfigurableProviders([
      { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], defaultBaseURL: `${openaiBase}/v1` },
      { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], defaultBaseURL: anthropicBase },
    ])
    ctx.provide('settings', {
      writable: true,
      describe: () => [{
        ns: 'llm-pi-ai',
        autoGenerate: false,
        schema: {},
        revision: 1,
        applies: 'live',
        value: {
          providers: {
            openai: { baseURL: `${openaiBase}/v1`, api: 'openai-completions', apiKeyEnv: 'TEST_OAI_KEY' },
            anthropic: { baseURL: anthropicBase, api: 'anthropic-messages', apiKeyEnv: 'TEST_ANT_KEY' },
          },
        },
      }],
    } as never)
    ctx.provide('credentials', {
      resolve: async (ref: string) => {
        if (ref === 'TEST_OAI_KEY') return { value: 'sk-oai-test' }
        if (ref === 'TEST_ANT_KEY') return { value: 'sk-ant-test' }
        return undefined
      },
    } as never)

    const puller = new UpstreamModelPuller(ctx)
    cleanups.push(async () => { puller.dispose() })

    const oai = await puller.pullProvider('openai', { force: true })
    expect(oai.source).toBe('upstream')
    expect(oai.models.map(item => item.id)).toEqual(['upstream-a', 'upstream-b'])
    expect(seenHeaders.openaiAuth).toBe('Bearer sk-oai-test')

    const ant = await puller.pullProvider('anthropic', { force: true })
    expect(ant.source).toBe('upstream')
    expect(ant.models.map(item => item.id)).toEqual(['claude-opus-4'])
    expect(seenHeaders.anthropicKey).toBe('sk-ant-test')
    expect(seenHeaders.anthropicVersion).toBe('2023-06-01')
  })

  it('falls back to adapter catalog when upstream listing returns HTTP 500', async () => {
    const brokenBase = await startMockServer((_req, res) => {
      res.writeHead(500)
      res.end('internal error')
    })

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    cleanups.push(async () => { await ctx.fiber.dispose() })

    ctx.llm.registerAdapter(['broken'], new CatalogAdapter([
      { provider: 'broken', id: 'fallback-model', name: 'Fallback Model' },
    ]))
    ctx.llm.registerConfigurableProviders([
      { provider: 'broken', displayName: 'Broken', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'broken'], defaultBaseURL: brokenBase },
    ])

    const puller = new UpstreamModelPuller(ctx)
    cleanups.push(async () => { puller.dispose() })

    const snapshot = await puller.pullProvider('broken', { force: true })
    expect(snapshot.source).toBe('catalog')
    expect(snapshot.models.map(item => item.id)).toEqual(['fallback-model'])
    expect(snapshot.error).toContain('500')
  })
})
