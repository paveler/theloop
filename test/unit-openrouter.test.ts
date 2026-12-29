import { describe, expect, it } from 'vitest'
import { createEngine } from '../src/app.js'
import type { Llm, RunResult } from '../src/contracts.js'
import type { EgressClient } from '../src/egress/client.js'
import { buildModel } from '../src/providers/factory.js'
import { bearer, runRequest, testConfig } from './helpers.js'

const llm: Llm = { provider: 'openrouter', model: 'openai/gpt-4.1-mini', params: {} }
const config = testConfig({ OPENROUTER_API_KEY: 'test-env-key' })

function transport(cost: unknown) {
  const sent: Request[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    sent.push(new Request(input, init))
    const frames = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14, cost } },
    ]
    const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }
  const egress = { providerFetchFor: () => fakeFetch } as unknown as EgressClient
  return { sent, egress }
}

describe('OpenRouter as a named provider (§9.1)', () => {
  it('uses named credentials, a conservative tool default and scoped context profiles', () => {
    const { egress } = transport(undefined)
    expect(() => buildModel(llm, testConfig(), egress)).toThrow(expect.objectContaining({ code: 'provider_key_missing' }))
    expect(() => buildModel({ ...llm, base_url: 'https://example.com/v1' }, config, egress)).toThrow(
      expect.objectContaining({ code: 'bad_request' }),
    )
    const model = buildModel(llm, config, egress)
    expect(model.capabilities).toEqual({ usage_in_stream: true, parallel_tools: false })
    expect(model.contextWindow).toBe(1_047_576)
    expect(buildModel({ ...llm, model: 'anthropic/claude-opus-4.5' }, config, egress).contextWindow).toBe(200_000)
    expect(buildModel({ ...llm, model: 'other/unknown' }, config, egress).contextWindow).toBe(config.maxContextFallback)
    expect(buildModel({ ...llm, context_window_tokens: 32_768 }, config, egress).contextWindow).toBe(32_768)
  })

  it.each(['openrouter', 'openai'])('keeps %s provider costs separate from caller pricing', async (provider) => {
    const { egress, sent } = transport(0.25)
    const engine = createEngine(config, { modelFactory: (entry, cfg) => buildModel(entry, cfg, egress) })
    try {
      const priced = {
        provider, api_key: 'fixture', model: provider === 'openrouter' ? llm.model : 'gpt-4.1-mini',
        pricing: { input: 1, output: 2, per_tokens: 1_000, currency: 'EUR' },
      }
      const res = await engine.app.request('/runs', {
        method: 'POST', headers: bearer(), body: JSON.stringify({ ...runRequest(), llm: priced }),
      })
      expect(res.status).toBe(200)
      const result = await res.json() as RunResult
      expect(sent[0]!.headers.get('authorization')).toBe('Bearer fixture')
      expect(result.usage.cost).toMatchObject({ amount: 0.016, currency: 'EUR' })
      const reported = result.usage.calls[0]!.provider_usage
      if (provider === 'openrouter') expect(reported).toEqual({ provider, cost: 0.25 })
      else expect(reported).toBeUndefined()
    } finally {
      await engine.shutdown()
    }
  })

  it.each([0.00042, 0, undefined, -1, '0.1'])('reads final-frame cost %j independently of pricing (§8)', async (cost) => {
    const { egress, sent } = transport(cost)
    const engine = createEngine(config, { modelFactory: (entry, cfg) => buildModel(entry, cfg, egress) })
    try {
      const res = await engine.app.request('/runs', {
        method: 'POST', headers: bearer(), body: JSON.stringify({ ...runRequest(), llm }),
      })
      expect(res.status).toBe(200)
      const result = await res.json() as RunResult
      expect(sent).toHaveLength(1)
      expect(sent[0]!.url).toBe('https://openrouter.ai/api/v1/chat/completions')
      expect(sent[0]!.headers.get('authorization')).toBe('Bearer test-env-key')
      expect(await sent[0]!.json()).toMatchObject({ model: llm.model, stream_options: { include_usage: true } })
      expect(result.usage.calls).toHaveLength(1)
      const call = result.usage.calls[0]!
      expect(call).toMatchObject({ provider: 'openrouter', input_tokens: 12, output_tokens: 2, estimated: false })
      if (cost === 0 || cost === 0.00042) expect(call.provider_usage).toEqual({ provider: 'openrouter', cost })
      else expect(call.provider_usage).toBeUndefined()
      expect(result.usage.cost).toBeUndefined()
    } finally {
      await engine.shutdown()
    }
  })
})
