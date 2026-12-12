import { afterEach, describe, expect, it } from 'vitest'
import { createEngine } from '../src/app.js'
import type { RunResult } from '../src/contracts.js'
import { bearer, json, runRequest, startServer, testConfig } from './helpers.js'

const MODEL = 'gpt-6.3-astra'
const CALL = { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'lookup', arguments: '{}', status: 'completed' }
const DEADLINE = { type: 'reasoning_deadline', id: 'rd_test', deadline: '2099-12-01T12:00:00Z', reason: 'activated' }
const TEXT = { type: 'message', id: 'msg_test', role: 'assistant', phase: 'final_answer',
  content: [{ type: 'output_text', text: 'Ready.', annotations: [] }] }
const USAGE = { input_tokens: 100, output_tokens: 24,
  input_tokens_details: { cached_tokens: 12, cache_write_tokens: 8, cache_write_tokens_details: { ttl_30m_tokens: 8 } },
  output_tokens_details: { reasoning_tokens: 9 } }

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function terminal(id: string, output: unknown[]) {
  return { id, status: 'completed', output, usage: USAGE, service_tier: 'fast' }
}

function stream(res: Parameters<Parameters<typeof startServer>[0]>[2], response: Record<string, unknown>, deltas: unknown[] = []) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const event of [...deltas, { type: 'response.completed', response }]) {
    res.write(`data: ${JSON.stringify(event)}\r\n\r\n`)
  }
  res.end()
}

async function setup(handler: Parameters<typeof startServer>[0]) {
  const local = await startServer(handler)
  const host = new URL(local.url).host
  const config = testConfig({
    OPENAI_BASE_URL: local.url + '/v1',
    EGRESS_HTTP_HOSTS: host,
    EGRESS_PRIVATE_CIDRS: '127.0.0.0/8',
    EGRESS_PUBLIC_PROVIDERS: '0',
  })
  cleanup.push(local.close)
  const engine = createEngine(config)
  cleanup.push(() => engine.shutdown())
  const post = (body: Record<string, unknown>) => engine.app.request('/runs', { method: 'POST', headers: bearer(), body: JSON.stringify(body) })
  return { local, post, engine }
}

function request(options: Record<string, unknown>, body: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...runRequest(),
    llm: { provider: 'openai', model: MODEL, api_key: 'test-key', openai_responses: options },
    ...body,
  }
}

function lookup(endpoint: string) {
  return { name: 'lookup', endpoint, input_schema: { type: 'object', properties: {} }, effect: 'read' }
}

describe('OpenAI Responses through POST /runs', () => {
  it('streams Responses and records native cache and reasoning usage', async () => {
    const { local, post } = await setup((_body, _req, res) =>
      stream(res, terminal('resp_test', [TEXT]), [{ type: 'response.output_text.delta', delta: 'Ready.' }]))
    const response = await post(request({ reasoning_effort: 'xhigh', cache_ttl: '12h', service_tier: 'fast' },
      { limits: { max_tokens: 100_000 } }))
    const result = await response.json() as RunResult
    expect(response.status).toBe(200)
    expect(result.status).toBe('completed')
    expect(result.context.window_tokens).toBe(1_050_000)
    expect(result.messages).toEqual([expect.objectContaining({ content: [{ type: 'text', text: 'Ready.' }] })])
    expect(result.usage.calls[0]).toMatchObject({
      input_tokens: 80, cache_read_tokens: 12, cache_write_tokens: 8, output_tokens: 24,
      reasoning_tokens: 9, openai: { service_tier: 'fast', cache_write_30m_tokens: 8 },
    })
    expect(local.requests[0]).toMatchObject({
      path: '/v1/responses', body: {
        store: false, stream: true, model: MODEL, max_output_tokens: 100_000,
        input: [expect.objectContaining({ role: 'developer' }), expect.objectContaining({ role: 'user' })],
        reasoning: { effort: 'xhigh' }, prompt_cache_options: { ttl: '12h' },
      },
    })
  })

  it('meets the separate hosted budget and keeps the response references', async () => {
    const search = { type: 'web_search_call', id: 'ws_test', status: 'completed' }
    const answer = { ...TEXT, content: [{ type: 'output_text', text: 'Ready.', annotations: [
      { type: 'url_citation', url: 'https://example.net/reference', title: 'Reference' },
    ] }] }
    const { local, post } = await setup((_body, _req, res) => stream(res, terminal('resp_test', [search, answer])))
    const result = await (await post(request({
      hosted_tools: [{ type: 'web_search' }], max_hosted_tool_calls: 2,
    }))).json() as RunResult
    expect(result.status).toBe('completed')
    expect(result.openai?.citations).toEqual([{ url: 'https://example.net/reference', title: 'Reference' }])
    expect(result.usage.calls[0]?.openai?.hosted_tool_calls).toBe(1)
    expect(result.tool_calls).toEqual([])
    expect(local.requests[0]?.body).toMatchObject({ tools: [{ type: 'web_search' }], max_tool_calls: 2 })
  })

  it('requires a caller project key and enough budget before submitting media', async () => {
    const { local, post } = await setup((_body, _req, res) => stream(res, terminal('resp_test', [TEXT])))
    const body = request({}, {
      messages: [{ role: 'user', content: [{ type: 'audio', file_id: 'file-audio' }, { type: 'video', file_id: 'file-video' }] }],
    })
    expect((await post({ ...body, llm: { provider: 'openai', model: MODEL, openai_responses: {} } })).status).toBe(400)
    expect((await (await post(body)).json() as RunResult).finish_reason).toBe('max_total_tokens')
    expect(local.requests).toHaveLength(0)
    const result = await (await post({ ...body, limits: { max_total_tokens: 1_000_000 } })).json() as RunResult
    expect(result.status).toBe('completed')
    expect(local.requests[0]?.body).toMatchObject({
      input: expect.arrayContaining([expect.objectContaining({ role: 'user', content: expect.arrayContaining([
        { type: 'input_audio', file_id: 'file-audio' },
        { type: 'input_video_reference', execution: 'server', file_id: 'file-video' },
      ]) })]),
      tools: [{ type: 'video_read', execution: 'server' }],
    })
  })

  it('continues a persistent response by ID after the local tool finishes', async () => {
    let count = 0
    const { local, post } = await setup((_body, req, res) => {
      if (req.url === '/tool') return json(res, 200, { status: 'ok', result: 'available' })
      if (req.url === '/v1/responses/resp_first') return json(res, 200, terminal('resp_first', [DEADLINE, CALL]))
      count++
      json(res, 200, count === 1 ? { id: 'resp_first', status: 'queued' } : terminal('resp_second', [TEXT]))
    })
    const response = await post(request({ persistent: true }, { tools: [lookup(local.url + '/tool')] }))
    const result = await response.json() as RunResult
    expect(result.status).toBe('completed')
    expect(result.usage.calls).toHaveLength(2)
    expect(local.requests.map((req) => req.path)).toEqual([
      '/v1/responses', '/v1/responses/resp_first', '/tool', '/v1/responses',
    ])
    const expected = {
      stream: false, store: true, background: true,
      reasoning: { experimental: { persistent: { deadline: '24h' } } },
      tools: [{ type: 'clock' }, expect.objectContaining({ name: 'lookup', strict: false })],
    }
    expect(local.requests[0]?.body).toMatchObject(expected)
    expect(local.requests[3]?.body).toMatchObject({
      ...expected, previous_response_id: 'resp_first',
      input: [{ type: 'function_call_output', call_id: 'call_test', output: 'available' }],
    })
  })

  it('replays complete encrypted reasoning in a later run when its history prefix matches', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'encrypted-test' }
    let count = 0
    const { local, post } = await setup((_body, _req, res) => {
      count++
      stream(res, terminal(`resp_test${count}`, count === 1 ? [reasoning, TEXT] : [TEXT]))
    })
    const first = request({}, { messages: [{ role: 'user', created_at: '2026-12-12T10:00:00Z', content: [{ type: 'text', text: 'Original' }] }] })
    const result = await (await post(first)).json() as RunResult
    const next = { role: 'user', created_at: '2026-12-12T10:01:00Z', content: [{ type: 'text', text: 'More' }] }
    expect(result.messages[0]).toHaveProperty('openai_replay')
    await post({ ...first, messages: [...(first.messages as unknown[]), ...result.messages, next] })
    expect(local.requests[1]?.body).toMatchObject({ input: expect.arrayContaining([reasoning, TEXT]) })
    await post({ ...first, system: 'Changed prefix', messages: [...(first.messages as unknown[]), ...result.messages, next] })
    expect(local.requests[2]?.body).not.toMatchObject({ input: expect.arrayContaining([reasoning]) })
  })

  it('does not retry or fall back on ambiguous acceptance of a background create', async () => {
    const { local, post } = await setup((_body, req) => { req.socket.destroy() })
    const result = await (await post(request({}, { llm: [
      { provider: 'openai', model: MODEL, api_key: 'test-key', openai_responses: { background: true } },
      { provider: 'openai', model: 'gpt-6.2-sol', api_key: 'test-key' },
    ] }))).json() as RunResult
    expect(result.status).toBe('failed')
    expect(result.llm_fallbacks).toEqual([])
    expect(result.usage.calls).toMatchObject([{ status: 'unknown' }])
    expect(local.requests).toHaveLength(1)
  })

  it('preserves reported usage for a processed refusal', async () => {
    const refused = { ...TEXT, content: [{ type: 'refusal', refusal: 'I cannot answer.' }] }
    const { post } = await setup((_body, _req, res) => stream(res, terminal('resp_test', [refused])))
    const result = await (await post(request({}))).json() as RunResult
    expect(result.status).toBe('failed')
    expect(result.error).toMatchObject({ code: 'provider_error', retriable: false })
    expect(result.usage.calls[0]).toMatchObject({ input_tokens: 80, output_tokens: 24, estimated: false })
  })
})

describe('OpenAI Responses safeguards', () => {
  it('cancels the known background job and keeps the billed attempt', async () => {
    const { local, post, engine } = await setup((_body, req, res) => {
      if (req.url === '/cb') return json(res, 200, {})
      if (req.url === '/v1/responses/resp_cancel/cancel') {
        return json(res, 200, { ...terminal('resp_cancel', []), status: 'cancelled' })
      }
      json(res, 200, { id: 'resp_cancel', status: 'in_progress' })
    })
    const response = await post(request({ persistent: true }, { wait: false, callback: { url: local.url + '/cb' } }))
    expect(response.status).toBe(202)
    const { run_id, cancel_url } = await response.json() as { run_id: string; cancel_url: string }
    await expect.poll(() => local.requests.some((req) => req.path === '/v1/responses/resp_cancel')).toBe(true)
    const cancelled = await engine.app.request(new URL(cancel_url).pathname + new URL(cancel_url).search, { method: 'POST' })
    expect(cancelled.status).toBe(200)
    expect(local.requests.filter((r) => r.path.endsWith('/cancel'))).toHaveLength(1)
    const result = await (await engine.app.request(`/runs/${run_id}`, { headers: bearer() })).json() as RunResult
    expect(result.status).toBe('cancelled')
    expect(result.usage.calls).toMatchObject([{ status: 'ok', output_tokens: 24 }])
  })

  it('refuses persistent continuation when an output item cannot be replayed', async () => {
    const { local, post } = await setup((_body, _req, res) =>
      json(res, 200, terminal('resp_test', [DEADLINE, { type: 'future_item' }, CALL])))
    const result = await (await post(request({ persistent: true }, { tools: [lookup(local.url + '/tool')] }))).json() as RunResult
    expect(result.status).toBe('failed')
    expect(result.error).toMatchObject({ code: 'provider_error', retriable: false })
    expect(result.tool_calls).toEqual([])
    expect(local.requests.map((req) => req.path)).toEqual(['/v1/responses'])
  })

  it('reports persistent deadline expiry and retains the partial answer', async () => {
    const { post } = await setup((_body, _req, res) => {
      json(res, 200, { ...terminal('resp_expired', [TEXT]), status: 'incomplete',
        incomplete_details: { reason: 'reasoning_deadline_exceeded' } })
    })
    const result = await (await post(request({ persistent: true }))).json() as RunResult
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('run_timeout')
    expect(result.messages).toMatchObject([{ role: 'assistant', partial: true, content: [{ type: 'text', text: 'Ready.' }] }])
  })

  it('restricts a text-only last step before creating the response', async () => {
    const { local, post } = await setup((_body, _req, res) => stream(res, terminal('resp_test', [TEXT])))
    await post(request({ hosted_tools: [{ type: 'web_search' }], max_hosted_tool_calls: 3 },
      { limits: { max_steps: 1 }, tools: [lookup(local.url + '/tool')] }))
    expect(local.requests).toHaveLength(1)
    expect(local.requests[0]?.body).toMatchObject({
      tool_choice: 'none', tools: [expect.objectContaining({ type: 'function', name: 'lookup' })],
    })
  })

  it('flags schema-valid JSON only after a completed model response', async () => {
    const payload = { ...TEXT, content: [{ type: 'output_text', text: '{"answer":"ready"}' }] }
    const { local, post } = await setup((_body, _req, res) => stream(res, terminal('resp_test', [payload])))
    const schema = { name: 'answer', schema: { type: 'object', additionalProperties: false,
      required: ['answer'], properties: { answer: { type: 'string' } } } }
    const result = await (await post(request({ json_schema: schema }))).json() as RunResult
    expect(local.requests[0]?.body).toMatchObject({ text: { format: { ...schema, type: 'json_schema', strict: true } } })
    expect(result.openai?.structured_output).toBe(true)
  })
})
