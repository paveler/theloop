/** Google AI Studio Interactions, pinned to the ordered steps revision (SPEC §9.8). */
import { setTimeout as sleep } from 'node:timers/promises'
import { APICallError } from 'ai'
import { asSchema, convertToBase64, type ModelMessage } from '@ai-sdk/provider-utils'
import type { GeminiInteractionsOptions, NativeProviderOutput } from '../contracts.js'
import { texts } from '../i18n.js'
import { redactSecrets } from '../log.js'
import { compileSchema } from '../runs/output-checks.js'
import { classifyProviderError, type NativeStep, type StepOutcome, type StreamStepParams } from '../runs/provider.js'
import { citation, fingerprint, object, ProviderReplay, ProviderWire, readEvents, readWire, records, string, uint, visibleParts, type Wire } from './native-step.js'

export const GEMINI_CONTEXT = 1_048_576
export const GEMINI_MEDIA_TOTAL_CAP = 2_000_000
const REVISION = '2026-05-20'
const INTERACTION_ID = /^v[12]_[A-Za-z0-9_-]{1,512}$/
const FILE_ID = /^[A-Za-z0-9_-]{1,120}$/
const GEMINI_MODELS = new Set(['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash'])
const HOSTED_STEPS = new Set(['google_search_call', 'google_search_result', 'code_execution_call', 'code_execution_result'])

export function knownGeminiModel(model: string): boolean {
  return GEMINI_MODELS.has(model)
}

interface Interaction {
  value: Wire
  steps: Wire[]
}

interface ClosedStep {
  block: Wire
  args: string
  closed: boolean
}

type AssistantParts = Exclude<Extract<ModelMessage, { role: 'assistant' }>['content'], string>
type UserParts = Exclude<Extract<ModelMessage, { role: 'user' }>['content'], string>

function knownOutput(block: Wire): boolean {
  return block.type === 'model_output' || block.type === 'thought' ||
    block.type === 'function_call' || HOSTED_STEPS.has(string(block.type))
}

function appendText(blocks: Wire[], delta: Wire, value: string): void {
  if (!value && !Array.isArray(delta.annotations)) return
  const last = blocks.at(-1)
  if (last?.type === 'text') {
    last.text = string(last.text) + value
    if (Array.isArray(delta.annotations)) last.annotations = [...records(last.annotations), ...records(delta.annotations)]
  } else {
    blocks.push({ type: 'text', text: value, ...(delta.annotations ? { annotations: delta.annotations } : {}) })
  }
}

function applyDelta(state: ClosedStep, delta: Wire): { text?: string; reasoning?: string } {
  const block = state.block
  switch (delta.type) {
    case 'text': {
      const blocks = records(block.content)
      appendText(blocks, delta, string(delta.text))
      block.content = blocks
      return { text: string(delta.text) }
    }
    case 'thought_summary': {
      const content = object(delta.content)
      if (content?.type === 'text') {
        const summary = records(block.summary)
        appendText(summary, content, string(content.text))
        block.summary = summary
        return { reasoning: string(content.text) }
      }
      break
    }
    case 'thought_signature':
      block.signature = string(delta.signature)
      break
    case 'arguments_delta':
      state.args += string(delta.arguments)
      break
    case 'url_citation': {
      const blocks = records(block.content)
      appendText(blocks, { annotations: [delta] }, '')
      block.content = blocks
      break
    }
    default:
      if (delta.type === 'function_call' || HOSTED_STEPS.has(string(delta.type))) Object.assign(block, delta)
      else if (delta.type != null) {
        // An unknown delta is not safe to synthesize for an authenticated checkpoint.
        block.unsupported_delta = true
      }
  }
  return {}
}

function visibleAssistant(content: AssistantParts): unknown[] {
  return content.flatMap<unknown>((part) => {
    if (part.type === 'text' && part.text) return [{ type: 'text', text: part.text }]
    if (part.type === 'tool-call') return [{ type: 'tool_call', id: part.toolCallId, name: part.toolName, input: part.input }]
    return []
  })
}

export class GeminiInteractions implements NativeStep {
  private readonly wire: ProviderWire
  private readonly replay: ProviderReplay
  private readonly stateful: boolean
  private readonly background: boolean
  private readonly validateJson
  private readonly media = new Map<string, Wire>()
  private readonly hosted: Wire[]
  private hostedStepsLeft: number
  private currentAction: string | undefined
  private last: { id: string; inputLength: number; digest: string } | undefined

  constructor(
    private readonly options: GeminiInteractionsOptions,
    private readonly model: string,
    base: string,
    key: string,
    secret: string,
    fetcher: typeof fetch,
  ) {
    this.wire = new ProviderWire(base, { 'x-goog-api-key': key, 'Api-Revision': REVISION }, fetcher)
    this.replay = new ProviderReplay(secret, ['gemini', REVISION, model, base, key])
    this.background = options.background === true
    this.stateful = this.background || options.state === 'provider'
    this.hosted = (options.hosted_tools ?? []).map((type) => ({ type }))
    this.hostedStepsLeft = options.max_hosted_steps ?? 0
    const format = options.json_schema
    this.validateJson = format && compileSchema(format.name, JSON.stringify(format.schema), 'gemini_json_schema_invalid')
  }

  private async mediaPart(id: string, type: string, signal: AbortSignal): Promise<Wire> {
    const cacheKey = type + ':' + id
    const cached = this.media.get(cacheKey)
    if (cached) return cached
    if (!FILE_ID.test(id) || (type !== 'audio' && type !== 'video')) throw new Error('Invalid Gemini file')
    const file = await readWire(await this.wire.request('/files/' + id, 'GET', signal))
    const mime = string(file.mimeType)
    const uri = string(file.uri)
    const match = /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/files\/([A-Za-z0-9_-]+)$/.exec(uri)
    if (file.state !== 'ACTIVE' || file.name !== 'files/' + id || match?.[1] !== id || !mime.startsWith(type + '/')) {
      throw new Error('Gemini file cannot be used')
    }
    const block = { type, uri, mime_type: mime }
    this.media.set(cacheKey, block)
    return block
  }

  private async user(part: UserParts[number], signal: AbortSignal): Promise<Wire> {
    if (part.type === 'image' && !(part.image instanceof URL)) {
      return { type: 'image', data: convertToBase64(part.image instanceof ArrayBuffer ? new Uint8Array(part.image) : part.image), mime_type: part.mediaType ?? 'image/png' }
    }
    if (part.type !== 'text') throw new Error('Unsupported Gemini prompt content')
    const media = part.providerOptions?.nativeProvider
    if (media?.media) return this.mediaPart(string(media.fileId), string(media.media), signal)
    return { type: 'text', text: part.text }
  }

  private async prompt(messages: ModelMessage[], scope: string, signal: AbortSignal) {
    const input: Wire[] = []
    const replayIds: Array<{ id: string; inputLength: number; digest: string }> = []
    const callIds = new Set<string>()
    const missingCallIds = new Set<string>()
    for (const message of messages) {
      if (message.role === 'user') {
        input.push({ type: 'user_input', content: typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : await Promise.all(message.content.map((part) => this.user(part, signal))) })
      } else if (message.role === 'assistant') {
        const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
        const signed = this.replay.read(
          message.providerOptions?.nativeProvider?.replay, fingerprint([scope, input]), fingerprint(visibleAssistant(parts)),
        )
        if (signed) {
          input.push(...signed.blocks)
          for (const block of signed.blocks) if (block.type === 'function_call') callIds.add(string(block.id))
          if (signed.id && INTERACTION_ID.test(signed.id)) {
            replayIds.push({ id: signed.id, inputLength: input.length, digest: fingerprint(input) })
          }
        } else {
          const content = parts.flatMap<Wire>((part) => {
            if (part.type === 'tool-call' && message.providerOptions?.nativeProvider?.replay) missingCallIds.add(part.toolCallId)
            return part.type === 'text' && part.text ? [{ type: 'text', text: part.text }] : []
          })
          if (content.length > 0) input.push({ type: 'model_output', content })
        }
      } else if (message.role === 'tool') {
        for (const part of message.content) {
          if (part.type !== 'tool-result') continue
          const value = 'value' in part.output ? part.output.value : part.output
          const result = typeof value === 'string' ? value : JSON.stringify(value)
          if (callIds.has(part.toolCallId)) {
            input.push({
              type: 'function_result', call_id: part.toolCallId, name: part.toolName,
              result: [{ type: 'text', text: result }], ...(part.output.type.startsWith('error-') ? { is_error: true } : {}),
            })
          } else {
            // A tool from an older turn or a different provider is historical context.
            input.push({ type: 'user_input', content: [{ type: 'text', text: `[${part.toolName}] ${result}` }] })
          }
        }
      }
    }
    const tail = messages.at(-1)
    const needsReplay = tail?.role === 'tool' && tail.content.some((part) =>
      part.type === 'tool-result' && missingCallIds.has(part.toolCallId))
    return { input, prior: replayIds.at(-1), needsReplay, callIds }
  }

  private async events(raw: Response, p: StreamStepParams, o: StepOutcome, started: number): Promise<Interaction> {
    const steps = new Map<number, ClosedStep>()
    return readEvents(raw, (event) => {
      const type = event.event_type ?? event.type
      const index = uint(event.index)
      const block = object(event.step)
      if (type === 'interaction.created' && this.stateful) {
        const id = string(object(event.interaction)?.id)
        if (INTERACTION_ID.test(id)) this.currentAction = id
      }
      if (type === 'step.start' && index !== undefined && block && !steps.has(index)) {
        steps.set(index, { block, args: '', closed: false })
        const initialText = block.type === 'model_output'
          ? records(block.content).filter((part) => part.type === 'text').map((part) => string(part.text)).join('') : ''
        const initialThinking = block.type === 'thought'
          ? records(block.summary).filter((part) => part.type === 'text').map((part) => string(part.text)).join('') : ''
        if (initialText || initialThinking) {
          o.sawContent = true
          o.firstContentMs ??= Date.now() - started
        }
        if (initialText) { o.text += initialText; p.onTextDelta(initialText) }
        if (initialThinking) { o.reasoningText += initialThinking; p.onReasoningDelta(initialThinking) }
      } else if (type === 'step.delta' && index !== undefined) {
        const entry = steps.get(index)
        const delta = object(event.delta)
        if (!entry || entry.closed || !delta) throw new Error('Invalid Gemini step delta')
        const { text, reasoning } = applyDelta(entry, delta)
        if (text || reasoning) {
          o.sawContent = true
          o.firstContentMs ??= Date.now() - started
        }
        if (text) {
          o.text += text
          p.onTextDelta(text)
        }
        if (reasoning) {
          o.reasoningText += reasoning
          p.onReasoningDelta(reasoning)
        }
      } else if (type === 'step.stop' && index !== undefined) {
        const entry = steps.get(index)
        if (!entry || entry.closed) throw new Error('Invalid Gemini step boundary')
        if (entry.args) {
          try { entry.block.arguments = JSON.parse(entry.args) } catch { entry.block.arguments = null }
        }
        entry.closed = true
      } else if (type === 'interaction.completed') {
        if ([...steps.values()].some((step) => !step.closed)) throw new Error('Unclosed Gemini step')
        return { value: object(event.interaction) ?? {}, steps: [...steps].sort((a, b) => a[0] - b[0]).map(([, step]) => step.block) }
      } else if (type === 'error' || type === 'interaction.failed') {
        return { value: { ...object(event.interaction), status: 'failed' }, steps: [] }
      }
      return undefined
    })
  }

  private async poll(value: Wire, id: string, signal: AbortSignal): Promise<Interaction> {
    let delay = 250
    while (value.status === 'in_progress' || value.status === 'queued' || value.status === 'pending') {
      await sleep(delay, undefined, { signal })
      delay = Math.min(delay * 2, 5000)
      let response: Response
      try {
        response = await this.wire.request('/interactions/' + id, 'GET', signal)
      } catch (error) {
        if (signal.aborted || (APICallError.isInstance(error) && error.statusCode != null &&
            error.statusCode !== 429 && error.statusCode < 500)) throw error
        continue
      }
      value = await readWire(response)
      if (value.id !== id) throw new Error('Unexpected Gemini interaction ID')
    }
    return { value, steps: records(value.steps) }
  }

  private charge(value: Wire, outcome: StepOutcome, hosted: boolean): void {
    const u = object(value.usage)
    const search = records(u?.grounding_tool_counts).find((row) => row.type === 'google_search' || row.tool_type === 'google_search')
    const input = uint(u?.total_input_tokens)
    const output = uint(u?.total_output_tokens)
    const thought = uint(u?.total_thought_tokens) ?? 0
    const internal = uint(u?.total_tool_use_tokens) ?? 0
    const billedSearches = uint(search?.count)
    outcome.providerUsage = {
      provider: 'gemini',
      ...(thought ? { thought_tokens: thought } : {}),
      ...(internal ? { tool_input_tokens: internal } : {}),
      ...(billedSearches !== undefined ? { billed_searches: billedSearches } : {}),
      ...(hosted ? { hosted_step: true } : {}),
    }
    if (input === undefined || output === undefined) return
    const total = uint(u?.total_tokens)
    const prompt = input + (total === undefined || total >= input + output + thought + internal ? internal : 0)
    const cached = Math.min(uint(u?.total_cached_tokens) ?? 0, input)
    outcome.usage = {
      inputTokens: prompt, outputTokens: output + thought, totalTokens: prompt + output + thought,
      inputTokenDetails: { noCacheTokens: prompt - cached, cacheReadTokens: cached, cacheWriteTokens: 0 },
      outputTokenDetails: { textTokens: output, reasoningTokens: thought },
    }
    if (total === undefined || total === prompt + output + thought) outcome.authoritativeUsage = true
  }

  private publish(interaction: Interaction, p: StreamStepParams, o: StepOutcome, hosted: boolean): NativeProviderOutput {
    const result: NativeProviderOutput = { provider: 'gemini' }
    const t = p.texts ?? texts()
    const sources: NonNullable<NativeProviderOutput['sources']> = []
    const suggestions: string[] = []
    const answer: string[] = []
    const summaries: string[] = []
    for (const step of interaction.steps) {
      if (step.type === 'model_output') {
        for (const part of records(step.content)) {
          if (part.type !== 'text') continue
          const text = string(part.text)
          if (text) {
            answer.push(text)
            o.parts.push({ type: 'text', text })
          }
          for (const annotation of records(part.annotations)) {
            const source = citation(annotation)
            if (source && sources.length < 100) sources.push(source)
          }
        }
      } else if (step.type === 'thought') {
        const text = records(step.summary).map((part) => string(part.text)).join('')
        if (text) {
          summaries.push(text)
          o.parts.push({ type: 'reasoning', text, provider: 'gemini', provider_metadata: {} })
        }
      } else if (step.type === 'google_search_result' && hosted) {
        for (const part of records(step.result)) {
          const html = string(part.search_suggestions)
          if (html && html.length <= 32_768 && suggestions.length < 4 && redactSecrets(html) === html) suggestions.push(html)
        }
      }
    }
    const text = answer.join('')
    if (text.startsWith(o.text) && text.length > o.text.length) p.onTextDelta(text.slice(o.text.length))
    o.text = text || o.text
    const reasoning = summaries.join('')
    if (reasoning.startsWith(o.reasoningText) && reasoning.length > o.reasoningText.length) p.onReasoningDelta(reasoning.slice(o.reasoningText.length))
    o.reasoningText = reasoning || o.reasoningText
    o.sawContent ||= !!(o.text || o.reasoningText)
    if (sources.length) result.sources = sources
    if (suggestions.length) result.search_suggestions = suggestions
    if (this.validateJson && interaction.value.status === 'completed') {
      try {
        if (!this.validateJson(JSON.parse(text))) throw new Error('Invalid structured result')
        result.structured_output = true
      } catch {
        o.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.nativeIncomplete }
      }
    }
    return result
  }

  async close(): Promise<void> {
    const id = this.currentAction
    this.currentAction = undefined
    if (!id) return
    try {
      const response = await this.wire.request('/interactions/' + id + '/cancel', 'POST', AbortSignal.timeout(2000))
      await response.body?.cancel()
    } catch {
      // The local run is already terminal, regardless of provider cleanup.
    }
  }

  async step(params: StreamStepParams, outcome: StepOutcome, started: number): Promise<StepOutcome> {
    const t = params.texts ?? texts()
    const signal = params.abortSignal
    const fail = (): void => {
      outcome.failure = { kind: 'unknown', code: 'provider_error', retriable: false, message: t.nativeIncomplete }
    }
    let posted = false
    let offered = false
    try {
      const system = params.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n')
      const declarations = await Promise.all(Object.entries(params.tools).map(async ([name, tool]) => ({
        type: 'function', name, description: tool.description,
        parameters: await asSchema(tool.inputSchema).jsonSchema,
      })))
      const scope = fingerprint([system, declarations, this.options.hosted_tools])
      const { input, prior, needsReplay, callIds } = await this.prompt(params.messages, scope, signal)
      const previous = this.stateful ? this.last ?? prior : undefined
      const continuation = previous && fingerprint(input.slice(0, previous.inputLength)) === previous.digest ? previous : undefined
      if (needsReplay || (this.currentAction && !continuation)) {
        outcome.noAttempt = true
        outcome.noRetry = true
        outcome.failure = { kind: 'failed', code: 'provider_error', retriable: false, message: t.nativeReplayMissing }
        return outcome
      }
      const textOnly = params.toolChoice === 'none' || params.lastStep
      const hosted = !textOnly && this.hostedStepsLeft > 0 ? this.hosted : []
      offered = hosted.length > 0
      const format = this.options.json_schema
      const body: Wire = {
        model: this.model, input: continuation ? input.slice(continuation.inputLength) : input,
        system_instruction: system || undefined, tools: [...declarations, ...hosted],
        previous_interaction_id: continuation?.id, store: this.stateful, stream: !this.background,
        background: this.background || undefined,
        response_format: format ? { type: 'text', mime_type: 'application/json', schema: format.schema } : undefined,
        generation_config: {
          max_output_tokens: params.maxTokens,
          thinking_level: this.options.thinking_level,
          thinking_summaries: this.options.thinking_summary ? 'auto' : undefined,
          tool_choice: textOnly && declarations.length > 0 ? 'none' : undefined,
          temperature: params.temperature, top_p: params.topP, stop_sequences: params.stopSequences,
        },
      }
      signal.throwIfAborted()
      posted = true
      const raw = await this.wire.request('/interactions', 'POST', signal, body)
      if (offered) this.hostedStepsLeft--
      outcome.noRetry = true
      let interaction: Interaction
      if (this.background) {
        const accepted = await readWire(raw)
        const id = string(accepted.id)
        if (!INTERACTION_ID.test(id)) throw new Error('Invalid Gemini interaction ID')
        this.currentAction = id
        interaction = await this.poll(accepted, id, signal)
      } else {
        interaction = await this.events(raw, params, outcome, started)
      }
      const id = string(interaction.value.id)
      const status = interaction.value.status
      if (status === 'requires_action' && this.stateful && INTERACTION_ID.test(id)) this.currentAction = id
      else this.currentAction = undefined
      this.charge(interaction.value, outcome, offered)
      const projection = this.publish(interaction, params, outcome, offered)
      if (projection.sources || projection.search_suggestions || projection.structured_output) outcome.providerOutput = projection
      const pending = interaction.steps.filter((step) => step.type === 'function_call')
      const valid = interaction.steps.every((block) => knownOutput(block) && !block.unsupported_delta)
      if (status === 'requires_action') {
        if (textOnly || !valid || !pending.length || (this.background && !outcome.authoritativeUsage)) fail()
        for (const call of pending) {
          const callId = string(call.id)
          const tool = string(call.name)
          const args = object(call.arguments)
          if (!callId || !tool || !args || !Object.hasOwn(params.tools, tool) || callIds.has(callId)) {
            fail()
            break
          }
          callIds.add(callId)
          outcome.toolCalls.push({ callId, tool, args })
          outcome.parts.push({ type: 'tool_call', call_id: callId, tool, args })
        }
      } else if (status !== 'completed' || pending.length || !valid) {
        const code = object(interaction.value.error)?.code
        if (!pending.length && (code === 'max_output_tokens' || code === 'MAX_TOKENS')) outcome.finishReason = 'length'
        else fail()
      }
      if (!outcome.failure && outcome.finishReason !== 'length') {
        outcome.providerReplay = this.replay.seal({
          prefix: fingerprint([scope, input]), visible: fingerprint(visibleParts(outcome.parts)),
          blocks: interaction.steps, ...(this.stateful && INTERACTION_ID.test(id) ? { id } : {}),
        })
        if (pending.length && (!outcome.providerReplay || (this.stateful && !INTERACTION_ID.test(id)))) fail()
        if (!outcome.failure && this.stateful && INTERACTION_ID.test(id)) {
          this.last = { id, inputLength: input.length + interaction.steps.length, digest: fingerprint([...input, ...interaction.steps]) }
        }
      }
      if (!outcome.failure && !signal.aborted) {
        outcome.finishReason ??= pending.length ? 'tool-calls' : 'stop'
        if (pending.length) outcome.providerContinuationOnly = true
        for (const call of outcome.toolCalls) params.onToolCall(call)
      }
    } catch (error) {
      if (signal.aborted) outcome.aborted = true
      else {
        outcome.failure = posted ? classifyProviderError(error, t) :
          { kind: 'failed', code: 'provider_error', retriable: false, message: t.nativeIncomplete }
        const ambiguous = posted && outcome.failure.kind === 'unknown'
        if (!posted || outcome.noRetry || (ambiguous && (this.stateful || offered))) {
          if (ambiguous && offered && !outcome.noRetry) this.hostedStepsLeft--
          if (offered) outcome.providerUsage ??= { provider: 'gemini', hosted_step: true }
          outcome.noRetry = true
          outcome.failure.retriable = false
        }
      }
      if (!posted) outcome.noAttempt = true
    } finally {
      outcome.aborted ||= signal.aborted
      if (outcome.failure || outcome.aborted) {
        outcome.toolCalls.length = 0
        outcome.parts = outcome.parts.filter((part) => part.type !== 'tool_call')
        outcome.providerReplay = undefined
        if (outcome.text && !outcome.parts.some((part) => part.type === 'text')) {
          outcome.parts.push({ type: 'text', text: outcome.text })
        }
        if (outcome.noRetry || outcome.aborted) await this.close()
      }
      if (outcome.sawContent) outcome.firstContentMs ??= Date.now() - started
      outcome.durationMs = Date.now() - started
    }
    return outcome
  }
}
