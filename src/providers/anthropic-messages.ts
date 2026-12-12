/** Opt-in Claude Messages features. Ordinary Claude still uses the SDK adapter. */
import { APICallError } from 'ai'
import { asSchema, convertToBase64, type ModelMessage, type ProviderOptions } from '@ai-sdk/provider-utils'
import type { AnthropicMessagesOptions, AssistantPart, NativeProviderOutput } from '../contracts.js'
import { texts } from '../i18n.js'
import { compileSchema } from '../runs/output-checks.js'
import { classifyProviderError, type NativeStep, type StepOutcome, type StreamStepParams } from '../runs/provider.js'
import { citation, fingerprint, object, ProviderReplay, ProviderWire, readEvents, records, string, uint, visibleParts, type Wire } from './native-step.js'

const THREAD_BETA = 'message-threads-2026-08-12'
const BUDGET_BETA = 'task-budgets-2026-03-13'
const BINDING_BETA = 'thinking-binding-controls-2026-08-01'
const MESSAGE_ID = /^msg_[A-Za-z0-9_-]{1,160}$/
const CURRENT_CLAUDE = new Set([
  'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7',
  'claude-sonnet-5-5', 'claude-haiku-5-5',
  'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2',
  'claude-mythos-5', 'claude-mythos-5-1', 'claude-mythos-5-2',
])

export function knownClaudeExtensionModel(model: string): boolean {
  return CURRENT_CLAUDE.has(model)
}

type Ready = { id: string; settings: string; count: number; digest: string }
type AssistantContent = Exclude<Extract<ModelMessage, { role: 'assistant' }>['content'], string>

function cacheOption(options: ProviderOptions | undefined): Wire {
  const marker = object(options?.anthropic?.cacheControl)
  return marker ? { cache_control: marker } : {}
}

function visible(content: AssistantContent): unknown[] {
  return content.flatMap<unknown>((part) => {
    if (part.type === 'text' && part.text) return [{ type: 'text', text: part.text }]
    if (part.type === 'tool-call') return [{ type: 'tool_call', id: part.toolCallId, name: part.toolName, input: part.input }]
    return []
  })
}

function assistantBlock(part: AssistantContent[number]): Wire[] {
  if (part.type === 'text' && part.text) return [{ type: 'text', text: part.text, ...cacheOption(part.providerOptions) }]
  if (part.type === 'tool-call') return [{ type: 'tool_use', id: part.toolCallId, name: part.toolName, input: part.input }]
  if (part.type !== 'reasoning') return []
  const metadata = part.providerOptions?.anthropic
  if (typeof metadata?.redactedData === 'string') return [{ type: 'redacted_thinking', data: metadata.redactedData }]
  if (typeof metadata?.signature === 'string') {
    return [{ type: 'thinking', thinking: part.text, signature: metadata.signature }]
  }
  return []
}

function knownBlock(block: Wire): boolean {
  const type = string(block.type)
  return type === 'text' || type === 'thinking' || type === 'redacted_thinking' ||
    type === 'tool_use' || type === 'server_tool_use' || type.endsWith('_tool_result')
}

function thoughtBlock(block: Wire): boolean {
  return block.type === 'thinking' || block.type === 'redacted_thinking'
}

function logicalHistory(history: Wire[]): Wire[] {
  return history.map((message) => ({
    role: message.role,
    content: records(message.content).map(({ cache_control: _marker, ...content }) => content),
  }))
}

function append(message: Wire[], role: 'assistant' | 'user', content: Wire[]): void {
  if (!content.length) return
  const last = message.at(-1)
  if (last?.role === role) last.content = [...records(last.content), ...content]
  else message.push({ role, content })
}

function parsedError(error: unknown): Wire | undefined {
  if (!APICallError.isInstance(error) || !error.responseBody) return undefined
  try { return object(object(JSON.parse(error.responseBody))?.error) } catch { return undefined }
}

export class AnthropicMessages implements NativeStep {
  private readonly wire: ProviderWire
  private readonly replay: ProviderReplay
  private readonly validateJson
  private readonly expired = new Set<string>()
  private lastThread: Ready | undefined
  private hostedStepsLeft: number
  private pauseTools: Wire[] | undefined
  private pausePrefix: string | undefined
  private container: string | undefined
  private searchLeft: number
  private fetchLeft: number

  constructor(
    private readonly options: AnthropicMessagesOptions,
    private readonly model: string,
    base: string,
    key: string,
    secret: string,
    fetcher: typeof fetch,
    private readonly cache: boolean,
  ) {
    this.wire = new ProviderWire(base, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, fetcher)
    this.replay = new ProviderReplay(secret, ['anthropic', 'messages-extensions-v1', model, base, key])
    const schema = options.json_schema
    this.validateJson = schema && compileSchema(schema.name, JSON.stringify(schema.schema), 'anthropic_json_schema_invalid')
    this.hostedStepsLeft = options.max_hosted_steps ?? 0
    this.searchLeft = options.max_search_uses ?? 8
    this.fetchLeft = options.max_fetch_uses ?? 8
  }

  private declarations(): Wire[] {
    return (this.options.hosted_tools ?? []).flatMap<Wire>((name) => {
      if (name === 'web_search' && this.searchLeft > 0) {
        return [{ type: 'web_search_20250305', name, max_uses: this.searchLeft }]
      }
      if (name === 'web_fetch' && this.fetchLeft > 0) {
        return [{ type: 'web_fetch_20250910', name, max_uses: this.fetchLeft }]
      }
      return name === 'code_execution' ? [{ type: 'code_execution_20260120', name }] : []
    })
  }

  private prompt(messages: ModelMessage[], scope: string) {
    const history: Wire[] = []
    const handles: Ready[] = []
    const callIds = new Set<string>()
    for (const message of messages) {
      if (message.role === 'user') {
        const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
        append(history, 'user', parts.flatMap<Wire>((part) => {
          if (part.type === 'text') return [{ type: 'text', text: part.text, ...cacheOption(part.providerOptions) }]
          if (part.type === 'image' && !(part.image instanceof URL)) {
            return [{
              type: 'image', source: { type: 'base64', media_type: part.mediaType ?? 'image/png', data: convertToBase64(part.image instanceof ArrayBuffer ? new Uint8Array(part.image) : part.image) },
              ...cacheOption(part.providerOptions),
            }]
          }
          return []
        }))
      }
      if (message.role === 'assistant') {
        const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
        const signed = this.replay.read(
          message.providerOptions?.nativeProvider?.replay, fingerprint([scope, logicalHistory(history)]), fingerprint(visible(parts)),
        )
        const blocks = signed?.blocks ?? parts.flatMap(assistantBlock)
        for (const block of blocks) if (block.type === 'tool_use') callIds.add(string(block.id))
        append(history, 'assistant', blocks)
        if (signed?.id && signed.settings && MESSAGE_ID.test(signed.id)) {
          handles.push({ id: signed.id, settings: signed.settings, count: history.length, digest: fingerprint(logicalHistory(history)) })
        }
      }
      if (message.role === 'tool') {
        append(history, 'user', message.content.flatMap<Wire>((part) => {
          if (part.type !== 'tool-result') return []
          const value = 'value' in part.output ? part.output.value : part.output
          let content: string | Wire[] = typeof value === 'string' ? value : JSON.stringify(value)
          if (part.output.type === 'content') {
            content = part.output.value.flatMap<Wire>((block) => {
              if (block.type === 'text') return [{ type: 'text', text: block.text }]
              if (block.type === 'custom' && block.providerOptions?.anthropic?.type === 'tool-reference') {
                return [{ type: 'tool_reference', tool_name: block.providerOptions.anthropic.toolName }]
              }
              return []
            })
          }
          return [{ type: 'tool_result', tool_use_id: part.toolCallId, content,
            ...(part.output.type.startsWith('error-') ? { is_error: true } : {}), ...cacheOption(part.providerOptions) }]
        }))
      }
    }
    return { history, prior: handles.at(-1), callIds }
  }

  private async stream(response: Response, p: StreamStepParams, o: StepOutcome, started: number): Promise<Wire> {
    let message: Wire = {}
    const blocks = new Map<number, { block: Wire; args: string; closed: boolean }>()
    return readEvents(response, (event) => {
      const index = uint(event.index)
      const block = object(event.content_block)
      if (event.type === 'message_start') message = object(event.message) ?? {}
      if (event.type === 'content_block_start' && index !== undefined && block && !blocks.has(index)) {
        blocks.set(index, { block, args: '', closed: false })
        const initialText = block.type === 'text' ? string(block.text) : ''
        const initialThinking = block.type === 'thinking' ? string(block.thinking) : ''
        if (initialText || initialThinking) {
          o.sawContent = true
          o.firstContentMs ??= Date.now() - started
        }
        if (initialText) { o.text += initialText; p.onTextDelta(initialText) }
        if (initialThinking) { o.reasoningText += initialThinking; p.onReasoningDelta(initialThinking) }
      }
      if (event.type === 'content_block_delta' && index !== undefined) {
        const item = blocks.get(index)
        const delta = object(event.delta)
        if (!item || item.closed || !delta) throw new Error('Invalid Claude content delta')
        if (delta.type === 'text_delta') {
          const text = string(delta.text)
          item.block.text = string(item.block.text) + text
          o.text += text
          if (text) p.onTextDelta(text)
        } else if (delta.type === 'thinking_delta') {
          const text = string(delta.thinking)
          item.block.thinking = string(item.block.thinking) + text
          o.reasoningText += text
          if (text) p.onReasoningDelta(text)
        } else if (delta.type === 'signature_delta') {
          item.block.signature = string(item.block.signature) + string(delta.signature)
        } else if (delta.type === 'input_json_delta') {
          item.args += string(delta.partial_json)
        } else if (delta.type === 'citations_delta' && object(delta.citation)) {
          item.block.citations = [...records(item.block.citations), delta.citation]
        } else if (delta.type != null) {
          item.block.unsupported_delta = true
        }
        if (o.text || o.reasoningText) {
          o.sawContent = true
          o.firstContentMs ??= Date.now() - started
        }
      }
      if (event.type === 'content_block_stop' && index !== undefined) {
        const item = blocks.get(index)
        if (!item || item.closed) throw new Error('Invalid Claude content boundary')
        if (item.args) {
          try { item.block.input = JSON.parse(item.args) } catch { item.block.input = null }
        }
        item.closed = true
      }
      if (event.type === 'message_delta') {
        message = {
          ...message, ...object(event.delta),
          usage: { ...object(message.usage), ...object(event.usage) },
        }
      }
      if (event.type === 'message_stop') {
        if ([...blocks.values()].some((item) => !item.closed)) throw new Error('Unclosed Claude content block')
        return { ...message, content: [...blocks].sort((a, b) => a[0] - b[0]).map(([, item]) => item.block) }
      }
      if (event.type === 'error') throw new Error('Claude returned a stream error')
      return undefined
    })
  }

  private charge(message: Wire, outcome: StepOutcome, offered: boolean): void {
    const usage = object(message.usage)
    const input = uint(usage?.input_tokens)
    const output = uint(usage?.output_tokens)
    const read = uint(usage?.cache_read_input_tokens) ?? 0
    const write = uint(usage?.cache_creation_input_tokens) ?? 0
    const server = object(usage?.server_tool_use)
    const searches = uint(server?.web_search_requests)
    const fetches = uint(server?.web_fetch_requests)
    const code = uint(server?.code_execution_requests)
    outcome.providerUsage = { provider: 'anthropic',
      ...(offered ? { hosted_step: true } : {}),
      ...(searches !== undefined ? { web_searches: searches } : {}),
      ...(fetches !== undefined ? { web_fetches: fetches } : {}),
      ...(code !== undefined ? { code_executions: code } : {}),
    }
    if (offered) {
      if (searches !== undefined) this.searchLeft = Math.max(0, this.searchLeft - searches)
      if (fetches !== undefined) this.fetchLeft = Math.max(0, this.fetchLeft - fetches)
    }
    if (input === undefined || output === undefined) return
    outcome.usage = {
      inputTokens: input + read + write, outputTokens: output, totalTokens: input + read + write + output,
      inputTokenDetails: { noCacheTokens: input, cacheReadTokens: read, cacheWriteTokens: write },
      outputTokenDetails: { textTokens: output, reasoningTokens: undefined },
    }
    outcome.authoritativeUsage = true
  }

  private extract(blocks: Wire[], outcome: StepOutcome): NativeProviderOutput {
    const sources: NonNullable<NativeProviderOutput['sources']> = []
    for (const block of blocks) {
      let part: AssistantPart | undefined
      if (block.type === 'text' && string(block.text)) {
        part = { type: 'text', text: string(block.text) }
        for (const raw of records(block.citations)) {
          const source = citation(raw)
          if (source && sources.length < 100) sources.push(source)
        }
      }
      if (block.type === 'thinking' && typeof block.signature === 'string') {
        part = { type: 'reasoning', text: string(block.thinking), provider: 'anthropic',
          provider_metadata: { signature: block.signature } }
      }
      if (block.type === 'redacted_thinking' && typeof block.data === 'string') {
        part = { type: 'reasoning', provider: 'anthropic', provider_metadata: { redactedData: block.data } }
      }
      if (part) outcome.parts.push(part)
    }
    return { provider: 'anthropic', ...(sources.length ? { sources } : {}) }
  }

  async step(params: StreamStepParams, outcome: StepOutcome, started: number): Promise<StepOutcome> {
    const t = params.texts ?? texts()
    const signal = params.abortSignal
    const textOnly = params.toolChoice === 'none' || params.lastStep
    const fail = (): void => {
      outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.nativeIncomplete }
    }
    let posted = false
    let offered = false
    let parent: Ready | undefined
    try {
      const wasPaused = this.pauseTools !== undefined
      const nativeTools = !textOnly && this.hostedStepsLeft > 0 ? this.pauseTools ?? this.declarations() : []
      offered = nativeTools.length > 0
      const system = params.messages.filter((message) => message.role === 'system').map((message) => ({
        type: 'text', text: message.content, ...cacheOption(message.providerOptions),
      }))
      const functions = await Promise.all(Object.entries(params.tools).map(async ([name, tool]) => ({
        name, description: tool.description, input_schema: await asSchema(tool.inputSchema).jsonSchema,
        ...cacheOption(tool.providerOptions),
        ...(tool.providerOptions?.anthropic?.deferLoading ? { defer_loading: true } : {}),
      })))
      const tools = [...functions, ...nativeTools]
      // Host grant is versioned by the whole turn at the wire level. Local caps can
      // disable a new turn without changing the authentication of earlier assistant blocks.
      const scope = fingerprint([system.map(({ text }) => text), functions.map(({ name, description, input_schema }) =>
        [name, description, input_schema]), this.options.hosted_tools])
      const { history, callIds, prior } = this.prompt(params.messages, scope)
      if (wasPaused && (!offered || fingerprint(logicalHistory(history)) !== this.pausePrefix)) {
        outcome.noAttempt = true
        outcome.noRetry = true
        outcome.failure = { kind: 'failed', code: 'provider_error', retriable: false, message: t.nativeReplayMissing }
        return outcome
      }
      const opts = params.providerOptions.anthropic
      const thinking = object(opts?.thinking)
      const binding = object(thinking?.blockBinding)
      const betas = [
        ...(this.options.thread ? [THREAD_BETA] : []),
        ...(this.options.task_budget_tokens ? [BUDGET_BETA] : []),
        ...(binding ? [BINDING_BETA] : []),
      ]
      const budget = this.options.task_budget_tokens
      const format = this.options.json_schema
      const choice = textOnly && tools.length ? { type: 'none' } : undefined
      const fields: Wire = {
        model: this.model,
        thinking: thinking ? {
          type: thinking.type, budget_tokens: thinking.budgetTokens,
          block_binding: binding ? { prefix_mismatch_behavior: binding.prefixMismatchBehavior } : undefined,
        } : undefined,
        output_config: opts?.effort || budget || format ? {
          effort: opts?.effort, task_budget: budget && !binding ? { type: 'tokens', total: budget } : undefined,
          format: format ? { type: 'json_schema', schema: format.schema } : undefined,
        } : undefined,
        tool_choice: choice,
        cache_control: this.options.thread && this.cache ? { type: 'ephemeral' } : undefined,
      }
      const settings = fingerprint([system, tools, fields, betas])
      const previous = this.lastThread ?? prior
      if (this.options.thread && previous && !this.expired.has(previous.id) &&
          previous.settings === settings && previous.count < history.length &&
          fingerprint(logicalHistory(history.slice(0, previous.count))) === previous.digest) parent = previous

      // On a rebase use the existing Anthropic drop-block policy for edited prefixes.
      if (this.options.thread && !parent && this.lastThread?.settings && this.lastThread.settings !== settings) {
        for (const message of history) message.content = records(message.content).filter((block) => !thoughtBlock(block))
      }
      const body: Wire = {
        ...fields, stream: true, max_tokens: params.maxTokens,
        system: parent || !system.length ? undefined : system,
        messages: parent ? history.slice(parent.count) : history.filter((message) => records(message.content).length > 0),
        tools: parent || !tools.length ? undefined : tools,
        thread: this.options.thread ? parent ? { type: 'continue', previous_message_id: parent.id } : { type: 'create' } : undefined,
        container: wasPaused ? this.container : undefined,
        temperature: params.temperature, top_p: params.topP, stop_sequences: params.stopSequences,
      }
      signal.throwIfAborted()
      posted = true
      const raw = await this.wire.request('/messages', 'POST', signal, body,
        betas.length ? { 'anthropic-beta': betas.join(',') } : undefined)
      outcome.noRetry = this.options.thread || offered
      if (offered) this.hostedStepsLeft--
      const message = await this.stream(raw, params, outcome, started)
      this.charge(message, outcome, offered)
      const blocks = records(message.content)
      const result = this.extract(blocks, outcome)
      const stop = message.stop_reason
      const id = string(message.id)
      outcome.providerRequestId = MESSAGE_ID.test(id) ? id : null
      const safeBlocks = blocks.every((block) => knownBlock(block) && !block.unsupported_delta)
      const calls = blocks.filter((block) => block.type === 'tool_use')
      if (stop === 'tool_use' && !textOnly && !offered && safeBlocks && calls.length) {
        for (const call of calls) {
          const callId = string(call.id)
          const tool = string(call.name)
          const args = object(call.input)
          if (!callId || !tool || !args || !Object.hasOwn(params.tools, tool) || callIds.has(callId)) {
            fail()
            break
          }
          callIds.add(callId)
          outcome.toolCalls.push({ callId, tool, args })
          outcome.parts.push({ type: 'tool_call', call_id: callId, tool, args })
        }
        outcome.finishReason = 'tool-calls'
      } else if (stop === 'max_tokens') {
        outcome.finishReason = 'length'
      } else if (stop === 'pause_turn' && offered && safeBlocks && !calls.length) {
        outcome.providerPause = true
        if (this.hostedStepsLeft === 0) outcome.hostedBudgetExhausted = true
        outcome.finishReason = 'pause_turn'
      } else if ((stop === 'end_turn' || stop === 'stop_sequence') && safeBlocks && !calls.length) {
        outcome.finishReason = 'stop'
        if (this.validateJson) {
          try {
            if (!this.validateJson(JSON.parse(outcome.text))) throw new Error('Invalid structured result')
            result.structured_output = true
          } catch { fail() }
        }
      } else {
        fail()
      }
      if (result.sources || result.structured_output) outcome.providerOutput = result
      if (!outcome.failure && outcome.finishReason !== 'length') {
        const threadId = this.options.thread && MESSAGE_ID.test(id) ? id : undefined
        outcome.providerReplay = this.replay.seal({
          prefix: fingerprint([scope, logicalHistory(history)]), visible: fingerprint(visibleParts(outcome.parts)),
          blocks, ...(threadId ? { id: threadId, settings } : {}),
        })
        if (!outcome.providerReplay && (outcome.providerPause || outcome.toolCalls.length)) fail()
        if (!outcome.failure && outcome.providerReplay) {
          const next = history.map((entry) => ({ ...entry }))
          append(next, 'assistant', blocks)
          if (threadId) this.lastThread = { id: threadId, settings, count: next.length, digest: fingerprint(logicalHistory(next)) }
          if (outcome.providerPause) {
            this.pauseTools = nativeTools
            this.pausePrefix = fingerprint(logicalHistory(next))
            const container = string(object(message.container)?.id)
            if (/^[A-Za-z0-9_-]{1,160}$/.test(container)) this.container = container
          }
        }
        if (!outcome.providerPause) {
          this.pauseTools = undefined
          this.pausePrefix = undefined
          this.container = undefined
        }
      }
      if (!outcome.failure && !signal.aborted) {
        for (const call of outcome.toolCalls) params.onToolCall(call)
      }
    } catch (error) {
      if (signal.aborted) outcome.aborted = true
      else {
        outcome.failure = classifyProviderError(error, t)
        const err = parsedError(error)
        if (parent && APICallError.isInstance(error) && error.statusCode === 404 &&
            [err?.type, err?.code].includes('thread_not_found')) {
          this.expired.add(parent.id)
          outcome.noRetry = false
          outcome.failure.retriable = true
        } else if (outcome.noRetry || (posted && outcome.failure.kind === 'unknown' && (offered || this.options.thread))) {
          if (offered && !outcome.noRetry) this.hostedStepsLeft--
          if (offered) outcome.providerUsage ??= { provider: 'anthropic', hosted_step: true }
          outcome.noRetry = true
          outcome.failure.retriable = false
        }
      }
      if (!posted) {
        outcome.noAttempt = true
        outcome.noRetry = true
      }
    } finally {
      outcome.aborted ||= signal.aborted
      if (outcome.failure || outcome.aborted) {
        outcome.toolCalls.length = 0
        outcome.parts = outcome.parts.filter((part) => part.type !== 'tool_call')
        outcome.providerReplay = undefined
        if (outcome.text && !outcome.parts.some((part) => part.type === 'text')) {
          outcome.parts.push({ type: 'text', text: outcome.text })
        }
      }
      outcome.sawContent ||= !!(outcome.text || outcome.reasoningText || outcome.toolCalls.length)
      if (outcome.sawContent) outcome.firstContentMs ??= Date.now() - started
      outcome.durationMs = Date.now() - started
    }
    return outcome
  }
}
