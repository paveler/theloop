/** Responses transport for one theloop step (SPEC §9.7). */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { APICallError } from 'ai'
import type { ValidateFunction } from 'ajv'
import {
  asSchema, EventSourceParserStream, readResponseWithSizeLimit,
  type ModelMessage,
} from '@ai-sdk/provider-utils'
import type { OpenAIResponsesOptions, RunResult, UsageCall } from '../contracts.js'
import { sha256 } from '../ids.js'
import { texts } from '../i18n.js'
import { redactSecrets } from '../log.js'
import { compileSchema } from '../runs/output-checks.js'
import { classifyProviderError, type StepOutcome, type StreamStepParams } from '../runs/provider.js'

type Item = Record<string, unknown> & { type: string }
type Result = NonNullable<RunResult['openai']>
type Accounting = NonNullable<UsageCall['openai']>
type Replay = { prefix: string; visible: string; items: Item[] }

const REPLAY_LIMIT = 262_144
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const ASSET_LIMIT = 4 * 1024 * 1024
const RESPONSE_ID = /^resp_[A-Za-z0-9_-]{1,160}$/
const PAID = new Set(['web_search_call', 'file_search_call', 'image_generation_call', 'code_interpreter_call'])
const REPLAY_TYPES = new Set([
  ...PAID, 'message', 'reasoning', 'function_call', 'reasoning_deadline', 'current_time_reminder',
  'clock_call', 'clock_call_output', 'video_read_call', 'video_read_call_output', 'compaction',
])

export const ASTRA = /^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/
export const MEDIA_INPUT_RESERVE = 922_000
export const LONG_RUN_TIMEOUT = 86_400_000

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function output(value: unknown): Item[] {
  return Array.isArray(value) ? value.filter((item): item is Item => typeof object(item)?.type === 'string') : []
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function int(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function digest(value: unknown): string {
  return sha256(JSON.stringify(value))
}

function assistantItems(content: Exclude<Extract<ModelMessage, { role: 'assistant' }>['content'], string>): Item[] {
  return content.flatMap<Item>((part) => {
    if (part.type === 'text' && part.text) return [{
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: part.text, annotations: [] }],
    }]
    if (part.type === 'tool-call') return [{
      type: 'function_call', call_id: part.toolCallId, name: part.toolName, arguments: JSON.stringify(part.input) ?? 'null',
    }]
    return []
  })
}

function visibleItems(parts: StepOutcome['parts']): Item[] {
  return assistantItems(parts.flatMap<Exclude<Extract<ModelMessage, { role: 'assistant' }>['content'], string>[number]>((part) => {
    if (part.type === 'text') return [part]
    if (part.type === 'tool_call') return [{ type: 'tool-call', toolCallId: part.call_id, toolName: part.tool, input: part.args }]
    return []
  }))
}

function userContent(part: Exclude<Extract<ModelMessage, { role: 'user' }>['content'], string>[number]): Item {
  if (part.type === 'image') {
    const data = part.image instanceof URL ? part.image.toString()
      : `data:${part.mediaType ?? 'image/png'};base64,${typeof part.image === 'string' ? part.image : Buffer.from(part.image instanceof ArrayBuffer ? new Uint8Array(part.image) : part.image).toString('base64')}`
    return { type: 'input_image', image_url: data, detail: 'auto' }
  }
  if (part.type === 'text') {
    const opts = part.providerOptions?.openaiResponses
    if (opts?.media === 'audio') return { type: 'input_audio', file_id: opts.fileId }
    if (opts?.media === 'video') return { type: 'input_video_reference', execution: 'server', file_id: opts.fileId }
    return { type: 'input_text', text: part.text }
  }
  throw new Error('Unsupported Responses prompt part')
}

export class OpenAIResponses {
  readonly persistent: boolean
  private readonly background: boolean
  private readonly secret: string
  private readonly hosted: Item[]
  private readonly validateStructured?: ValidateFunction
  private hostedRemaining: number
  private readonly backgroundContinuation = randomUUID()
  private previous: { id: string; count: number; digest: string } | undefined
  private cutoff: number | undefined

  constructor(
    readonly options: OpenAIResponsesOptions,
    private readonly model: string,
    private readonly baseURL: string,
    private readonly apiKey: string,
    engineToken: string,
    private readonly providerFetch: typeof fetch,
    private readonly thinking?: number,
  ) {
    this.persistent = options.persistent === true
    this.background = this.persistent || options.background === true
    this.secret = createHmac('sha256', engineToken).update(JSON.stringify([baseURL, model, apiKey])).digest('hex')
    this.hosted = (options.hosted_tools ?? []).map((tool) => tool.type === 'code_interpreter'
      ? { type: tool.type, container: { type: 'auto' } }
      : tool)
    this.hostedRemaining = options.max_hosted_tool_calls ?? 0
    if (options.json_schema) {
      this.validateStructured = compileSchema(
        options.json_schema.name, JSON.stringify(options.json_schema.schema), 'openai_json_schema_invalid',
      )
    }
  }

  private sign(encoded: string): Buffer {
    return createHmac('sha256', this.secret).update(encoded).digest()
  }

  private seal(replay: Replay): string | undefined {
    const json = JSON.stringify(replay)
    if (redactSecrets(json) !== json) return undefined
    const encoded = Buffer.from(json).toString('base64url')
    if (encoded.length + 47 > REPLAY_LIMIT) return undefined
    return `1.${encoded}.${this.sign(encoded).toString('base64url')}`
  }

  private unseal(value: unknown, prefix: Item[], visible: Item[]): Item[] | undefined {
    if (typeof value !== 'string' || value.length > REPLAY_LIMIT) return undefined
    const [version, encoded, tag, extra] = value.split('.')
    if (version !== '1' || !encoded || !tag || extra !== undefined) return undefined
    const signature = Buffer.from(tag, 'base64url')
    if (signature.length !== 32 || !timingSafeEqual(signature, this.sign(encoded))) return undefined
    const replay = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Replay
    if (replay.prefix === digest(prefix) && replay.visible === digest(visible)) return replay.items
    return undefined
  }

  private input(messages: ModelMessage[]): Item[] {
    const items: Item[] = []
    for (const message of messages) {
      switch (message.role) {
        case 'system':
          items.push({ type: 'message', role: 'developer', content: message.content })
          break
        case 'user':
          items.push({ type: 'message', role: 'user', content: typeof message.content === 'string'
            ? message.content : message.content.map(userContent) })
          break
        case 'assistant': {
          const visible = assistantItems(typeof message.content === 'string'
            ? [{ type: 'text', text: message.content }] : message.content)
          items.push(...(this.unseal(message.providerOptions?.openaiResponses?.replay, items, visible) ?? visible))
          break
        }
        case 'tool':
          for (const part of message.content) {
            if (part.type !== 'tool-result') continue
            const value = 'value' in part.output ? part.output.value : part.output
            items.push({
              type: 'function_call_output', call_id: part.toolCallId,
              output: typeof value === 'string' ? value : JSON.stringify(value),
            })
          }
          break
      }
    }
    return items
  }

  private async request(path: string, method: 'GET' | 'POST', signal: AbortSignal, body?: unknown): Promise<Response> {
    const url = `${this.baseURL}/responses${path}`
    const response = await this.providerFetch(url, {
      method, signal,
      headers: { Authorization: `Bearer ${this.apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (!response.ok) {
      // Read a bounded error body for classification. Credentials never enter the request error.
      const content = await readResponseWithSizeLimit({ response, url, maxBytes: 16_384 }).catch(() => undefined)
      throw new APICallError({
        message: 'OpenAI Responses request failed',
        url, requestBodyValues: undefined, statusCode: response.status,
        responseHeaders: Object.fromEntries(response.headers),
        responseBody: content ? new TextDecoder().decode(content) : undefined,
      })
    }
    return response
  }

  private async json(response: Response): Promise<Record<string, unknown>> {
    const bytes = await readResponseWithSizeLimit({ response, url: response.url, maxBytes: MAX_RESPONSE_BYTES })
    return object(JSON.parse(new TextDecoder().decode(bytes))) ?? {}
  }

  private async cancel(id: string): Promise<Record<string, unknown> | undefined> {
    try {
      return await this.json(await this.request(`/${id}/cancel`, 'POST', AbortSignal.timeout(2000)))
    } catch {
      return undefined
    }
  }

  private async poll(id: string, response: Record<string, unknown>, signal: AbortSignal) {
    let delay = 250
    while (response.status === 'queued' || response.status === 'in_progress') {
      await sleep(delay, undefined, { signal })
      delay = Math.min(delay * 2, 5000)
      let polled: Response
      try {
        polled = await this.request(`/${id}`, 'GET', signal)
      } catch (error) {
        if (signal.aborted || (APICallError.isInstance(error) && error.statusCode != null &&
            error.statusCode < 500 && error.statusCode !== 429)) throw error
        continue
      }
      const next = await this.json(polled)
      if (next.id !== id) throw new Error('Unexpected OpenAI background response ID')
      response = next
    }
    return response
  }

  private async stream(response: Response, p: StreamStepParams, o: StepOutcome, started: number): Promise<Record<string, unknown>> {
    if (!response.body) throw new Error('Missing OpenAI Responses stream')
    const decoder = new TextDecoder()
    let bytes = 0
    const decoded = response.body
      .pipeThrough(new TransformStream<Uint8Array, string>({
        transform: (chunk, controller) => {
          const text = decoder.decode(chunk, { stream: true })
          bytes += chunk.byteLength
          if (bytes > MAX_RESPONSE_BYTES) throw new Error('OpenAI Responses stream is too large')
          controller.enqueue(text)
        },
        flush: (controller) => controller.enqueue(decoder.decode()),
      }))
      .pipeThrough(new EventSourceParserStream())
    const reader = decoded.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) throw new Error('OpenAI Responses stream closed before completion')
        if (value.data === '[DONE]') continue
        const event = object(JSON.parse(value.data))
        if (!event) continue
        const type = str(event.type)
        if (type === 'response.created') {
          const id = str(object(event.response)?.id)
          if (RESPONSE_ID.test(id)) o.providerRequestId = id
        }
        if (type === 'response.output_text.delta' || type === 'response.reasoning_summary_text.delta') {
          const delta = str(event.delta)
          if (!delta) continue
          o.firstContentMs ??= Date.now() - started
          o.sawContent = true
          if (type === 'response.output_text.delta') {
            o.text += delta
            p.onTextDelta(delta)
          } else {
            o.reasoningText += delta
            p.onReasoningDelta(delta)
          }
        }
        if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
          return object(event.response) ?? {}
        }
        if (type === 'error') throw new Error('OpenAI Responses stream returned an error')
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  private account(response: Record<string, unknown>, outcome: StepOutcome, used: number): void {
    const usage = object(response.usage)
    const details = object(usage?.input_tokens_details)
    const write = object(details?.cache_write_tokens_details)
    const tier = str(response.service_tier)
    const accounting: Accounting = {
      ...(tier ? { service_tier: tier } : {}),
      ...(write ? { cache_write_30m_tokens: int(write.ttl_30m_tokens), cache_write_12h_tokens: int(write.ttl_12h_tokens) } : {}),
      ...(used ? { hosted_tool_calls: used } : {}),
    }
    outcome.openaiUsage = accounting
    if (!usage) return
    const input = int(usage.input_tokens)
    const cacheRead = int(details?.cached_tokens)
    const cacheWrite = int(details?.cache_write_tokens) || int(write?.ttl_30m_tokens) + int(write?.ttl_12h_tokens)
    const reasoning = int(object(usage.output_tokens_details)?.reasoning_tokens)
    const out = int(usage.output_tokens)
    outcome.usage = {
      inputTokens: input,
      outputTokens: out,
      totalTokens: input + out,
      inputTokenDetails: { noCacheTokens: Math.max(0, input - cacheRead - cacheWrite), cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
      outputTokenDetails: { reasoningTokens: reasoning, textTokens: Math.max(0, out - reasoning) },
    }
  }

  private complete(response: Record<string, unknown>, params: StreamStepParams, outcome: StepOutcome, functionsAllowed: boolean): Item[] {
    const items = output(response.output)
    const t = params.texts ?? texts()
    const result: Result = {}
    const citations: NonNullable<Result['citations']> = []
    const assets: NonNullable<Result['assets']> = []
    let assetBytes = 0
    let refused = false
    let unexpectedFunction = false
    const complete = response.status === 'completed'
    for (const item of items) {
      if (item.type === 'message') {
        for (const part of output(item.content)) {
          if (part.type === 'output_text' && typeof part.text === 'string') {
            outcome.parts.push({ type: 'text', text: part.text })
            for (const annotation of output(part.annotations)) {
              if (annotation.type === 'url_citation' && /^https?:\/\//i.test(str(annotation.url)) && citations.length < 100) {
                citations.push({ url: redactSecrets(str(annotation.url)).slice(0, 2048), title: redactSecrets(str(annotation.title)).slice(0, 512) })
              }
              if (annotation.type === 'container_file_citation' && assets.length < 32) {
                const file = ['file_id', 'container_id', 'filename'].map((key) => redactSecrets(str(annotation[key])).slice(0, 512))
                if (file.every(Boolean)) assets.push({ type: 'file', file_id: file[0]!, container_id: file[1]!, filename: file[2]! })
              }
            }
          }
          refused ||= part.type === 'refusal'
        }
      } else if (item.type === 'reasoning') {
        const summary = output(item.summary).map((part) => str(part.text)).join('\n')
        if (summary) outcome.parts.push({ type: 'reasoning', text: summary, provider: 'openai-responses', provider_metadata: {} })
      } else if (item.type === 'function_call' && complete) {
        if (!functionsAllowed) {
          unexpectedFunction = true
          continue
        }
        if (params.abortSignal.aborted) continue
        const callId = str(item.call_id)
        const tool = str(item.name)
        if (!callId || !tool || outcome.toolCalls.some((call) => call.callId === callId)) {
          throw new Error('Invalid function call in OpenAI Responses output')
        }
        let args: unknown
        let invalid = !Object.hasOwn(params.tools, tool)
        try {
          args = JSON.parse(str(item.arguments))
        } catch {
          args = str(item.arguments)
          invalid = true
        }
        outcome.toolCalls.push({ callId, tool, args, ...(invalid ? { invalid } : {}) })
        outcome.parts.push({ type: 'tool_call', call_id: callId, tool, args })
      } else if (item.type === 'image_generation_call' && typeof item.result === 'string' &&
        assetBytes + item.result.length <= ASSET_LIMIT && /^[A-Za-z0-9+/]+={0,2}$/.test(item.result)) {
        assets.push({ type: 'image', base64: item.result })
        assetBytes += item.result.length
      }
    }
    const terminalText = outcome.parts.map((part) => part.type === 'text' ? part.text : '').join('')
    const terminalReasoning = outcome.parts.filter((part) => part.type === 'reasoning').map((part) => part.text).join('\n')
    if (terminalText.startsWith(outcome.text) && terminalText.length > outcome.text.length) {
      params.onTextDelta(terminalText.slice(outcome.text.length))
    }
    if (!outcome.reasoningText && terminalReasoning) params.onReasoningDelta(terminalReasoning)
    outcome.text = terminalText || outcome.text
    outcome.reasoningText ||= terminalReasoning
    outcome.sawContent ||= !!(outcome.text || outcome.reasoningText || outcome.toolCalls.length)
    if (citations.length) result.citations = citations
    if (assets.length) result.assets = assets
    if (refused || object(response.incomplete_details)?.reason === 'content_filter') {
      outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.openaiRefusal }
    } else if (response.status === 'incomplete' && object(response.incomplete_details)?.reason === 'max_output_tokens') {
      outcome.finishReason = 'length'
    } else if (this.deadlineExpired(response)) {
      outcome.failure = { kind: 'unknown', code: 'run_timeout', retriable: false, message: t.openaiDeadline }
    } else if (unexpectedFunction) {
      outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.openaiIncomplete, toolChoiceViolation: true }
    } else if (!complete) {
      outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.openaiIncomplete }
    } else if (outcome.toolCalls.length) {
      outcome.finishReason = 'tool-calls'
    } else {
      outcome.finishReason = 'stop'
      if (this.validateStructured && terminalText.trim()) {
        try {
          if (!this.validateStructured(JSON.parse(terminalText))) throw new Error('Invalid structured output')
          result.structured_output = true
        } catch {
          outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.openaiIncomplete }
        }
      }
    }
    if (Object.keys(result).length > 0) outcome.openaiResult = result
    return items
  }

  private deadlineExpired(response: Record<string, unknown>): boolean {
    return object(response.incomplete_details)?.reason === 'reasoning_deadline_exceeded'
  }

  async step(params: StreamStepParams, outcome: StepOutcome, started: number): Promise<StepOutcome> {
    const signal = params.abortSignal
    const t = params.texts ?? texts()
    let acceptedId: string | undefined
    let grant = 0
    let posted = false
    let usageAccounted = false
    try {
      if (this.cutoff != null && Date.now() >= this.cutoff) {
        outcome.failure = { kind: 'failed', code: 'run_timeout', retriable: false, message: t.openaiDeadline }
        outcome.noRetry = true
        outcome.noAttempt = true
        return outcome
      }
      const input = this.input(params.messages)
      const previous = this.persistent ? this.previous : undefined
      if (previous && digest(input.slice(0, previous.count)) !== previous.digest) {
        outcome.failure = { kind: 'failed', code: 'provider_error', retriable: false, message: t.openaiPrefix }
        outcome.noRetry = true
        outcome.noAttempt = true
        return outcome
      }
      const infra: Item[] = []
      if (this.persistent) infra.push({ type: 'clock' })
      if (input.some((item) => output(item.content).some((part) => part.type === 'input_video_reference'))) {
        infra.push({ type: 'video_read', execution: 'server' })
      }
      const functions = await Promise.all(Object.entries(params.tools).map(async ([name, tool]) => ({
        type: 'function', name, description: tool.description,
        parameters: await asSchema(tool.inputSchema).jsonSchema, strict: false,
      })))
      const textOnly = params.toolChoice === 'none' || params.openaiDisableHosted
      const paid = textOnly || this.hostedRemaining <= 0 ? [] : this.hosted
      grant = paid.length ? this.hostedRemaining : 0
      const options = this.options
      const effort = options.reasoning_effort ?? (this.thinking == null ? undefined : this.thinking >= 8000 ? 'high' : 'medium')
      const reasoning = this.persistent
        ? { experimental: { persistent: { deadline: '24h' } }, summary: options.reasoning_summary }
        : effort || options.reasoning_summary || options.reasoning_mode
          ? { effort, summary: options.reasoning_summary, mode: options.reasoning_mode } : undefined
      const discounted = options.completion_window === '2h' || options.completion_window === '8h'
      const body = {
        model: this.model,
        input: previous ? input.slice(previous.count) : input,
        previous_response_id: previous?.id,
        stream: !this.background,
        store: this.background,
        background: this.background || undefined,
        background_options: options.completion_window
          ? { completion_window: options.completion_window, continuation_id: this.backgroundContinuation } : undefined,
        context_management: options.compact_threshold
          ? [{ type: 'compaction', compact_threshold: options.compact_threshold }] : undefined,
        include: ['reasoning.encrypted_content'],
        max_output_tokens: params.maxTokens,
        max_tool_calls: grant || undefined,
        reasoning,
        service_tier: discounted ? 'default' : options.service_tier,
        temperature: params.temperature,
        top_p: params.topP,
        text: options.verbosity || options.json_schema ? {
          verbosity: options.verbosity,
          format: options.json_schema ? { type: 'json_schema', strict: true, ...options.json_schema } : undefined,
        } : undefined,
        prompt_cache_options: options.cache_ttl ? { ttl: options.cache_ttl } : undefined,
        tools: [...infra, ...paid, ...functions],
        tool_choice: textOnly
          ? infra.length ? { type: 'allowed_tools', mode: 'auto', tools: infra.map(({ type }) => ({ type })) } : 'none'
          : undefined,
      }
      signal.throwIfAborted()
      posted = true
      const raw = await this.request('', 'POST', signal, body)
      outcome.noRetry = true
      let response
      if (this.background) {
        response = await this.json(raw)
        const id = str(response.id)
        if (!RESPONSE_ID.test(id)) throw new Error('Invalid OpenAI background response ID')
        acceptedId = id
        outcome.providerRequestId = id
        response = await this.poll(id, response, signal)
      } else {
        response = await this.stream(raw, params, outcome, started)
      }
      if (RESPONSE_ID.test(str(response.id))) outcome.providerRequestId = str(response.id)
      const received = output(response.output)
      const used = received.filter((item) => PAID.has(item.type)).length
      this.hostedRemaining = Math.max(0, this.hostedRemaining - used)
      this.account(response, outcome, used)
      usageAccounted = true
      const items = this.complete(response, params, outcome, !textOnly)
      if (outcome.sawContent) outcome.firstContentMs ??= Date.now() - started
      const deadline = items.find((item) => item.type === 'reasoning_deadline')
      if (this.persistent && deadline) {
        const time = Date.parse(str(deadline.deadline))
        if (Number.isFinite(time)) this.cutoff = Math.min(this.cutoff ?? time, time)
      }
      if (this.persistent && !outcome.failure && outcome.toolCalls.length && this.cutoff == null) {
        outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.openaiIncomplete }
      }
      if (!outcome.failure && outcome.finishReason !== 'length' && items.every((item) => REPLAY_TYPES.has(item.type))) {
        outcome.openaiReplay = this.seal({ prefix: digest(input), visible: digest(visibleItems(outcome.parts)), items })
        if (this.persistent && acceptedId && outcome.openaiReplay) {
          this.previous = { id: acceptedId, count: input.length + items.length, digest: digest([...input, ...items]) }
        }
      }
      if (!outcome.failure && this.persistent && outcome.toolCalls.length > 0 &&
          (!acceptedId || this.previous?.id !== acceptedId)) {
        outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.openaiPrefix }
      }
      if (!outcome.failure && !signal.aborted) {
        for (const call of outcome.toolCalls) params.onToolCall(call)
      }
    } catch (error) {
      if (signal.aborted) {
        outcome.aborted = true
        if (acceptedId) {
          const cancelled = await this.cancel(acceptedId)
          if (cancelled?.usage) {
            const used = output(cancelled.output).filter((item) => PAID.has(item.type)).length
            this.hostedRemaining = Math.max(0, this.hostedRemaining - used)
            this.account(cancelled, outcome, used)
            usageAccounted = true
          }
        }
      } else {
        outcome.failure = classifyProviderError(error, t)
        if (outcome.noRetry) {
          outcome.failure = { ...outcome.failure, kind: 'unknown', retriable: false }
          if (acceptedId) await this.cancel(acceptedId)
        } else if ((this.background || grant > 0) && outcome.failure.kind === 'unknown') {
          outcome.noRetry = true
          outcome.failure.retriable = false
        } else if (previousDeadlineFailure(error)) {
          outcome.noRetry = true
          outcome.failure = { kind: 'failed', code: 'run_timeout', retriable: false, message: t.openaiDeadline }
        }
      }
    } finally {
      if (posted && !usageAccounted && outcome.failure?.kind !== 'failed' && grant) {
        this.hostedRemaining = Math.max(0, this.hostedRemaining - grant)
        outcome.openaiUsage = { hosted_tool_calls: grant }
      }
      outcome.aborted ||= signal.aborted
      if (outcome.failure || outcome.aborted) {
        outcome.toolCalls.length = 0
        outcome.parts = outcome.parts.filter((part) => part.type !== 'tool_call')
        if (outcome.text && !outcome.parts.some((part) => part.type === 'text')) {
          outcome.parts.unshift({ type: 'text', text: outcome.text })
        }
      }
      outcome.durationMs = Date.now() - started
    }
    return outcome
  }
}

function previousDeadlineFailure(error: unknown): boolean {
  return APICallError.isInstance(error) && error.statusCode === 400 &&
    Boolean(error.responseBody?.includes('reasoning_deadline_exceeded'))
}
