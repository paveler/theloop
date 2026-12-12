import { afterEach, describe, expect, it } from 'vitest'
import { createEngine } from '../src/app.js'
import type { RunResult } from '../src/contracts.js'
import { bearer, json, runRequest, startServer, testConfig } from './helpers.js'

type Handler = Parameters<typeof startServer>[0]
type Response = Parameters<Handler>[2]
const cleanup: Array<() => Promise<void>> = []
const user = { role: 'user', created_at: '2026-12-12T10:00:00Z', content: [{ type: 'text', text: 'Check the room.' }] }
const lookup = (endpoint: string) => ({ name: 'lookup', endpoint, input_schema: { type: 'object', properties: {} }, effect: 'read' })
const thought = { type: 'thought', signature: 'gemini-encrypted-thought' }
const geminiCall = { type: 'function_call', id: 'check_1', name: 'lookup', arguments: {} }
const answer = { type: 'model_output', content: [{ type: 'text', text: 'The room is ready.' }] }
const geminiUsage = { total_input_tokens: 80, total_output_tokens: 12, total_thought_tokens: 20,
  total_cached_tokens: 45, total_tool_use_tokens: 5, total_tokens: 117 }
const claudeCall = { type: 'tool_use', id: 'toolu_check_1', name: 'lookup', input: {} }

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function setup(handler: Handler) {
  const local = await startServer(handler)
  const host = new URL(local.url).host
  const engine = createEngine(testConfig({
    GEMINI_BASE_URL: local.url + '/v1beta',
    ANTHROPIC_BASE_URL: local.url + '/v1',
    EGRESS_HTTP_HOSTS: host,
    EGRESS_PRIVATE_CIDRS: '127.0.0.0/8',
    EGRESS_PUBLIC_PROVIDERS: '0',
  }))
  cleanup.push(local.close, () => engine.shutdown())
  const post = (body: Record<string, unknown>) => engine.app.request('/runs', { method: 'POST', headers: bearer(), body: JSON.stringify(body) })
  return { local, post, engine }
}

function gemini(options: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { ...runRequest(), messages: [user], llm: {
    provider: 'gemini', model: 'gemini-4-hydrogen', api_key: 'gemini-test-credential', gemini_interactions: options,
  }, ...extra }
}

function claude(options: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { ...runRequest(), messages: [user], llm: {
    provider: 'anthropic', model: 'claude-opus-5-5', api_key: 'claude-test-credential', anthropic_messages: options,
  }, ...extra }
}

function interaction(id: string, steps: unknown[], status = 'completed') {
  return { id, status, steps, usage: geminiUsage }
}

function events(res: Response, rows: unknown[]) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(rows.map((row) => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n')
}

function geminiSse(res: Response, id: string, status = 'completed', withTool = false) {
  const steps = withTool ? [
    { event_type: 'step.start', index: 0, step: { type: 'thought' } },
    { event_type: 'step.delta', index: 0, delta: { type: 'thought_signature', signature: thought.signature } },
    { event_type: 'step.stop', index: 0 },
    { event_type: 'step.start', index: 1, step: geminiCall },
    { event_type: 'step.delta', index: 1, delta: { type: 'arguments_delta', arguments: '{}' } },
    { event_type: 'step.stop', index: 1 },
  ] : [
    { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
    { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'The room is ready.' } },
    { event_type: 'step.stop', index: 0 },
  ]
  events(res, [
    { event_type: 'interaction.created', interaction: { id, status: 'in_progress' } },
    ...steps,
    { event_type: 'interaction.completed', interaction: { id, status, usage: geminiUsage } },
  ])
}

function claudeSse(res: Response, id: string, stop: string, content: Record<string, unknown>[], usage: Record<string, unknown> = {}) {
  events(res, [
    { type: 'message_start', message: { id, usage: { input_tokens: 30, cache_read_input_tokens: 8 } } },
    ...content.flatMap((block, index) => {
      const text = block.type === 'text' ? String(block.text ?? '') : undefined
      return [
        { type: 'content_block_start', index, content_block: text === undefined ? block : { ...block, text: '' } },
        ...(text === undefined ? [] : [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }]),
        { type: 'content_block_stop', index },
      ]
    }),
    { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 20, ...usage } },
    { type: 'message_stop' },
  ])
}

describe('Gemini Interactions over controlled egress', () => {
  it('assembles a requires_action terminal event and replays the thought and tool result', async () => {
    let calls = 0
    const { local, post } = await setup((_body, req, res) => {
      if (req.url === '/tool') return json(res, 200, { status: 'ok', result: 'available' })
      if (++calls === 1) return geminiSse(res, 'v1_first', 'requires_action', true)
      geminiSse(res, 'v1_final')
    })
    const response = await post(gemini({}, { tools: [lookup(local.url + '/tool')] }))
    const result = await response.json() as RunResult
    expect(result.status).toBe('completed')
    expect(local.requests.map((req) => req.path)).toEqual(['/v1beta/interactions', '/tool', '/v1beta/interactions'])
    expect(local.requests[0]?.headers).toMatchObject({ 'api-revision': '2026-05-20', 'x-goog-api-key': 'gemini-test-credential' })
    expect(local.requests[2]?.body).toMatchObject({
      system_instruction: 'You are an assistant.', store: false, stream: true,
      input: expect.arrayContaining([thought, geminiCall, {
        type: 'function_result', call_id: 'check_1', name: 'lookup', result: [{ type: 'text', text: 'available' }],
      }]),
      tools: [expect.objectContaining({ type: 'function', name: 'lookup' })],
    })
    expect(result.usage.calls[0]).toMatchObject({ input_tokens: 40, output_tokens: 32, cache_read_tokens: 45,
      reasoning_tokens: 20, estimated: false, provider_usage: { provider: 'gemini', tool_input_tokens: 5 } })
  })

  it('never dispatches a function without requires_action and retains authoritative usage', async () => {
    const { local, post } = await setup((_body, _req, res) => geminiSse(res, 'v1_bad', 'completed', true))
    const result = await (await post(gemini({}, { tools: [lookup(local.url + '/tool')] }))).json() as RunResult
    expect(result.status).toBe('failed')
    expect(result.tool_calls).toEqual([])
    expect(result.usage.calls).toMatchObject([{ status: 'ok', output_tokens: 32 }])
    expect(local.requests).toHaveLength(1)
  })

  it('continues a background checkpoint by ID with the complete configuration and new results only', async () => {
    let created = 0
    const { local, post } = await setup((_body, req, res) => {
      if (req.url === '/tool') return json(res, 200, { status: 'ok', result: 'available' })
      if (req.url === '/v1beta/interactions/v1_first') {
        return json(res, 200, interaction('v1_first', [thought, geminiCall], 'requires_action'))
      }
      if (++created === 1) return json(res, 200, { id: 'v1_first', status: 'in_progress' })
      json(res, 200, interaction('v1_final', [answer]))
    })
    const result = await (await post(gemini({ background: true, thinking_level: 'high' },
      { tools: [lookup(local.url + '/tool')], limits: { max_steps: 2 } }))).json() as RunResult
    expect(result.status).toBe('completed')
    expect(result.usage.calls).toHaveLength(2)
    expect(local.requests.map((req) => req.path)).toEqual(['/v1beta/interactions', '/v1beta/interactions/v1_first', '/tool', '/v1beta/interactions'])
    expect(local.requests[3]?.body).toMatchObject({
      previous_interaction_id: 'v1_first', background: true, stream: false, store: true,
      system_instruction: 'You are an assistant.',
      tools: [expect.objectContaining({ type: 'function', name: 'lookup' })],
      generation_config: { thinking_level: 'high', tool_choice: 'none' },
      input: [{ type: 'function_result', call_id: 'check_1', name: 'lookup', result: [{ type: 'text', text: 'available' }] }],
    })
  })

  it('checks audio and video metadata before composing provider input', async () => {
    const { local, post } = await setup((_body, req, res) => {
      if (req.url?.startsWith('/v1beta/files/')) {
        const id = req.url.split('/').at(-1)
        return json(res, 200, { name: 'files/' + id, state: 'ACTIVE', mimeType: id === 'audio' ? 'audio/mpeg' : 'video/mp4',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/' + id })
      }
      geminiSse(res, 'v1_final')
    })
    const audio = { type: 'audio', source: { provider: 'gemini', file_id: 'audio' } }
    const video = { type: 'video', source: { provider: 'gemini', file_id: 'video' } }
    const body = gemini({}, { messages: [{ ...user, content: [audio, video] }], limits: { max_total_tokens: 1_100_000 } })
    const refused = await post({ ...body, llm: { provider: 'gemini', model: 'gemini-4-hydrogen' } })
    expect(refused.status).toBe(400)
    expect(local.requests).toHaveLength(0)
    const result = await (await post(body)).json() as RunResult
    expect(result.status).toBe('completed')
    expect(local.requests.at(-1)?.body).toMatchObject({
      input: [{ type: 'user_input', content: expect.arrayContaining([
        { type: 'audio', mime_type: 'audio/mpeg', uri: 'https://generativelanguage.googleapis.com/v1beta/files/audio' },
        { type: 'video', mime_type: 'video/mp4', uri: 'https://generativelanguage.googleapis.com/v1beta/files/video' },
      ]) }],
    })
  })

  it('does not resubmit a background interaction when acceptance is ambiguous', async () => {
    const { local, post } = await setup((_body, req) => { req.socket.destroy() })
    const result = await (await post(gemini({ background: true }))).json() as RunResult
    expect(result.status).toBe('failed')
    expect(result.usage.calls).toMatchObject([{ status: 'unknown', estimated: true }])
    expect(local.requests).toHaveLength(1)
  })

  it('cancels the known background interaction after timeout', async () => {
    const { local, post } = await setup((_body, req, res) => {
      if (req.url?.endsWith('/cancel')) return json(res, 200, { id: 'v1_first', status: 'cancelled' })
      json(res, 200, { id: 'v1_first', status: 'in_progress' })
    })
    const result = await (await post(gemini({ background: true }, { limits: { timeout_ms: 350 } }))).json() as RunResult
    expect(result.error?.code).toBe('run_timeout')
    expect(local.requests.map((req) => req.path)).toEqual([
      '/v1beta/interactions', '/v1beta/interactions/v1_first', '/v1beta/interactions/v1_first/cancel',
    ])
  })
})

describe('Claude Messages extensions', () => {
  it('carries a task budget across full-history tool continuation without decrementing it locally', async () => {
    let calls = 0
    const { local, post } = await setup((_body, req, res) => {
      if (req.url === '/tool') return json(res, 200, { status: 'ok', result: 'available' })
      if (++calls === 1) return claudeSse(res, 'msg_first', 'tool_use', [claudeCall])
      claudeSse(res, 'msg_last', 'end_turn', [{ type: 'text', text: 'Ready.' }])
    })
    const result = await (await post(claude({ task_budget_tokens: 40_000 }, { tools: [lookup(local.url + '/tool')] }))).json() as RunResult
    expect(result.status).toBe('completed')
    expect(local.requests[0]?.headers['anthropic-beta']).toBe('task-budgets-2026-03-13')
    expect(local.requests[2]?.body).toMatchObject({ output_config: { task_budget: { type: 'tokens', total: 40_000 } },
      messages: expect.arrayContaining([{ role: 'assistant', content: [claudeCall] }]) })
    expect(result.usage.calls[0]).toMatchObject({ input_tokens: 30, output_tokens: 20, cache_read_tokens: 8 })
  })

  it('continues an authenticated Claude thread and recreates it after explicit expiry', async () => {
    let calls = 0
    const { local, post } = await setup((_body, _req, res) => {
      if (++calls === 2) return json(res, 404, { error: { type: 'thread_not_found' } })
      claudeSse(res, `msg_test${calls}`, 'end_turn', [{ type: 'text', text: 'Ready.' }])
    })
    const first = claude({ thread: true })
    const result = await (await post(first)).json() as RunResult
    expect(result.messages[0]).toHaveProperty('provider_replay')
    const second = await (await post({ ...first, messages: [user, ...result.messages, {
      ...user, created_at: '2026-12-12T10:01:00Z',
    }] })).json() as RunResult
    expect(second.status).toBe('completed')
    expect(local.requests[1]?.body).toMatchObject({ thread: { type: 'continue', previous_message_id: 'msg_test1' },
      messages: [expect.objectContaining({ role: 'user' })] })
    expect(local.requests[1]?.body).not.toHaveProperty('system')
    expect(local.requests[1]?.body).not.toHaveProperty('tools')
    expect(local.requests[2]?.body).toMatchObject({ thread: { type: 'create' },
      messages: expect.arrayContaining([{ role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] }]) })
    expect(second.usage.calls).toMatchObject([{ status: 'failed', output_tokens: 0 }, { status: 'ok', output_tokens: 20 }])
  })

  it('resumes a hosted pause with exact blocks and no intervening user message', async () => {
    const tool = { type: 'server_tool_use', id: 'srvtoolu_test', name: 'web_search', input: { query: 'example' } }
    let count = 0
    const { local, post } = await setup((_body, _req, res) => {
      if (++count === 1) return claudeSse(res, 'msg_first', 'pause_turn', [tool])
      claudeSse(res, 'msg_last', 'end_turn', [{ type: 'text', text: 'Done.', citations: [
        { type: 'web_search_result_location', url: 'https://example.net/', title: 'Source' },
      ] }], { server_tool_use: { web_search_requests: 1 } })
    })
    const options = { hosted_tools: ['web_search'], max_hosted_steps: 2, max_search_uses: 2 }
    expect((await post(claude(options, { tools: [lookup(local.url + '/tool')] }))).status).toBe(400)
    const result = await (await post(claude(options))).json() as RunResult
    expect(result.status).toBe('completed')
    expect(result.tool_calls).toEqual([])
    expect(local.requests[1]?.body).toMatchObject({ tools: [
      { type: 'web_search_20250305', name: 'web_search', max_uses: 2 },
    ], messages: [expect.objectContaining({ role: 'user' }), { role: 'assistant', content: [tool] }] })
    expect(result.usage.calls[1]?.provider_usage).toMatchObject({ web_searches: 1, hosted_step: true })
    expect(result.provider_output?.sources).toEqual([{ type: 'url', url: 'https://example.net/', title: 'Source' }])
  })
})

describe('Native adapter contract boundaries', () => {
  it('refuses Gemini background tools at a checkpoint without final usage', async () => {
    const { local, post } = await setup((_body, _req, res) => {
      json(res, 200, { id: 'v1_uncertain', status: 'requires_action', steps: [thought, geminiCall] })
    })
    const result = await (await post(gemini({ background: true }, { tools: [lookup(local.url + '/tool')] }))).json() as RunResult
    expect(result.status).toBe('failed')
    expect(result.tool_calls).toEqual([])
    expect(result.usage.calls).toMatchObject([{ status: 'unknown', estimated: true }])
    expect(local.requests.map((req) => req.path)).toEqual([
      '/v1beta/interactions', '/v1beta/interactions/v1_uncertain/cancel',
    ])
  })

  it('rejects a tampered Gemini replay before dispatching or sending the tool continuation', async () => {
    const call = { ...geminiCall, id: 'write_1' }
    let creates = 0
    const { local, post } = await setup((_body, req, res) => {
      if (req.url === '/tool') return json(res, 200, { status: 'deferred', operation_id: 'intent-1' })
      if (++creates === 1) {
        return events(res, [
          { event_type: 'step.start', index: 0, step: thought },
          { event_type: 'step.stop', index: 0 },
          { event_type: 'step.start', index: 1, step: call },
          { event_type: 'step.stop', index: 1 },
          { event_type: 'interaction.completed', interaction: { id: 'v1_first', status: 'requires_action', usage: geminiUsage } },
        ])
      }
      geminiSse(res, 'v1_second')
    })
    const options = { tools: [{ ...lookup(local.url + '/tool'), effect: 'write' }],
      idempotency_key: 'original', meta: { session_id: 'test-thread' }, history_revision: 1 }
    const first = await (await post(gemini({}, options))).json() as RunResult
    expect(first.status).toBe('awaiting_tool')
    const assistant = first.messages[0]
    expect(assistant).toMatchObject({ provider_replay: expect.any(String),
      content: [{ type: 'tool_call', operation_id: 'intent-1' }] })
    const tool = { role: 'tool', call_id: 'write_1', tool: 'lookup', result: 'done', is_error: false }
    const bad = await (await post(gemini({}, { ...options, idempotency_key: 'bad',
      meta: { session_id: 'test-bad' }, messages: [user, { ...assistant, provider_replay: 'tampered' }, tool] }))).json() as RunResult
    expect(bad.status).toBe('failed')
    expect(local.requests).toHaveLength(2)
    const good = await (await post(gemini({}, { ...options, idempotency_key: 'good',
      meta: { session_id: 'test-good' }, messages: [user, assistant, tool] }))).json() as RunResult
    expect(good.status).toBe('completed')
    expect(local.requests[2]?.body).toMatchObject({ input: expect.arrayContaining([call,
      { type: 'function_result', call_id: 'write_1', name: 'lookup', result: [{ type: 'text', text: 'done' }] }]) })
  })

  it('reports Gemini citations and provider billed searches without estimating tool prices', async () => {
    const { local, post } = await setup((_body, _req, res) => json(res, 200, {
      ...interaction('v1_final', [
        { type: 'google_search_result', call_id: 'search_1', result: [{ search_suggestions: '<div>Search suggestions</div>' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'Ready.', annotations: [
          { type: 'url_citation', url: 'https://example.net/', title: 'Source' },
        ] }] },
      ]), usage: { ...geminiUsage, grounding_tool_counts: [{ type: 'google_search', count: 2 }] },
    }))
    const options = { background: true, hosted_tools: ['google_search'], max_hosted_steps: 1 }
    const result = await (await post(gemini(options))).json() as RunResult
    expect(result.status).toBe('completed')
    expect(result.provider_output).toEqual({ provider: 'gemini',
      sources: [{ type: 'url', url: 'https://example.net/', title: 'Source' }],
      search_suggestions: ['<div>Search suggestions</div>'] })
    expect(result.usage.calls[0]?.provider_usage).toMatchObject({ billed_searches: 2, hosted_step: true })
    expect(result.usage.cost).toBeUndefined()
    expect(local.requests[0]?.body).toMatchObject({ tools: [{ type: 'google_search' }] })
  })

  it('validates Claude structured output and only flags a schema-valid result', async () => {
    const schema = { name: 'check', schema: { type: 'object', additionalProperties: false,
      properties: { ready: { type: 'boolean' } }, required: ['ready'] } }
    const { local, post } = await setup((_body, _req, res) =>
      claudeSse(res, 'msg_final', 'end_turn', [{ type: 'text', text: '{"ready":true}' }]))
    const result = await (await post(claude({ json_schema: schema }))).json() as RunResult
    expect(result.status).toBe('completed')
    expect(result.provider_output).toEqual({ provider: 'anthropic', structured_output: true })
    expect(local.requests[0]?.body).toMatchObject({ output_config: { format: { type: 'json_schema', schema: schema.schema } } })
  })
})
