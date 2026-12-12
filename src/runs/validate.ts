/**
 * POST /runs validation (SPEC §4.2, §5, §10, §11.4).
 * Everything that can be refused before the run is created is refused here: the contract,
 * the history invariant, write-tool context, egress, provider and key, limits.
 */
import type { Config } from '../config.js'
import {
  BUILTIN_TOOLS,
  LIMIT_CAPS,
  LIMIT_DEFAULTS,
  PROVIDER_IDS,
  RunRequestSchema,
  type Limits,
  type Llm,
  type RunRequest,
} from '../contracts.js'
import type { EgressClient } from '../egress/client.js'
import { EngineError } from '../errors.js'
import { ASTRA, LONG_RUN_TIMEOUT } from '../providers/openai-responses.js'
import { knownClaudeExtensionModel } from '../providers/anthropic-messages.js'
import { GEMINI_MEDIA_TOTAL_CAP, knownGeminiModel } from '../providers/gemini-interactions.js'
import { log } from '../log.js'
import type { ModelFactory, ResolvedModel } from '../providers/factory.js'
import { validateImages } from './images.js'
import { assertLastMessage, assertToolInvariant } from './messages.js'
import { compileOutputChecks, type CompiledOutputCheck } from './output-checks.js'
import { usesSkills } from './skills.js'

/** One entry of the `llm` chain, built and checked on receipt (SPEC §9.5). */
export interface LlmCandidate {
  index: number
  llm: Llm
  resolved: ResolvedModel
}

export interface ValidatedRun {
  request: RunRequest
  /** The `llm` chain in order; one entry for a single-model request (SPEC §9.5). */
  candidates: LlmCandidate[]
  limits: Limits
  sessionId: string | null
  /** Format gate for the final answer (SPEC §5.4); [] — no checks. */
  outputChecks: CompiledOutputCheck[]
}

export function validateRunRequest(
  raw: unknown,
  deps: { config: Config; egress: EgressClient; modelFactory: ModelFactory },
): ValidatedRun {
  // a provider outside the allowlist gets its own code, not a generic bad_request (SPEC §12.1)
  const rawLlm = (raw as { llm?: unknown } | null)?.llm
  const entries = Array.isArray(rawLlm) ? rawLlm : [rawLlm]
  entries.forEach((entry, index) => {
    const rawProvider = (entry as { provider?: unknown } | null | undefined)?.provider
    if (typeof rawProvider === 'string' && !(PROVIDER_IDS as readonly string[]).includes(rawProvider)) {
      const where = Array.isArray(rawLlm) ? `llm.${index}.provider` : 'llm.provider'
      throw new EngineError('provider_not_allowed', `${where}: provider ${rawProvider} is not in the allowlist`)
    }
  })

  const parsed = RunRequestSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path.join('.') ?? ''
    throw new EngineError('bad_request', `invalid body: ${path ? `${path}: ` : ''}${issue?.message ?? ''}`.trim())
  }
  const request = parsed.data
  validateResponses(request)
  validateNativeProviders(request)

  // history invariant: every tool_call has a paired tool message, and the history ends
  // with user or tool (SPEC §5)
  assertToolInvariant(request.messages)
  assertLastMessage(request.messages)

  // context for write tools (SPEC §4.2)
  const hasWrite = request.tools.some((t) => t.effect === 'write')
  if (hasWrite) {
    const missing: string[] = []
    if (!request.idempotency_key) missing.push('idempotency_key')
    if (typeof request.meta.session_id !== 'string' || request.meta.session_id.length === 0) {
      missing.push('meta.session_id')
    }
    if (request.history_revision == null) missing.push('history_revision')
    if (missing.length > 0) {
      throw new EngineError(
        'write_context_missing',
        'write tools require idempotency_key, meta.session_id and history_revision',
        { missing },
      )
    }
  }

  assertSkills(request)

  if (!request.callback && !request.wait) {
    throw new EngineError('bad_request', 'callback.url or wait: true is required')
  }

  // egress: tools, callback, images (SPEC §11.4, §5.3)
  for (const tool of request.tools) deps.egress.assertAllowed(tool.endpoint, `tool:${tool.name}`)
  if (request.callback) deps.egress.assertAllowed(request.callback.url, 'callback')
  // every entry is checked now: a broken fallback must not wait for the primary to fail (SPEC §9.5)
  request.llm_chain.forEach((llm, index) =>
    inEntry(request, index, () => validateImages(request.messages, deps.egress, deps.config, llm.provider)),
  )
  assertSameCurrency(request.llm_chain)

  // a schema that does not compile is a 400 on receipt, not a surprise at the end of the run (SPEC §5.4)
  const outputChecks = compileOutputChecks(request.output_checks)

  const candidates = request.llm_chain.map((llm, index) => ({
    index,
    llm,
    resolved: inEntry(request, index, () => deps.modelFactory(llm, deps.config, deps.egress)),
  }))
  const limits = resolveLimits(request, Math.max(...candidates.map((c) => c.resolved.maxTokensCap)))

  for (const llm of request.llm_chain) warnUnknownParams(llm)

  const sessionId =
    typeof request.meta.session_id === 'string' && request.meta.session_id.length > 0
      ? request.meta.session_id
      : null

  return { request, candidates, limits, sessionId, outputChecks }
}

/**
 * Skills and deferred tools (SPEC §4.2, §6.8). Checked only when the request uses the
 * feature: a request without it keeps working with an HTTP tool named like a built-in.
 */
function assertSkills(request: RunRequest): void {
  if (!usesSkills(request)) return
  const reserved = new Set<string>(Object.values(BUILTIN_TOOLS))
  request.tools.forEach((tool, index) => {
    if (reserved.has(tool.name)) {
      throw new EngineError(
        'bad_request',
        `tools[${index}].name "${tool.name}" is reserved when skills or deferred tools are used`,
      )
    }
  })

  // a deferred tool outside every skill is reachable through search_tools
  const toolNames = new Set(request.tools.map((t) => t.name))
  const seen = new Set<string>()
  request.skills.forEach((skill, index) => {
    if (seen.has(skill.name)) throw new EngineError('bad_request', `skills[${index}].name "${skill.name}" is duplicated`)
    seen.add(skill.name)
    for (const name of skill.tools) {
      if (!toolNames.has(name)) throw new EngineError('bad_request', `skills[${index}].tools: unknown tool "${name}"`)
    }
  })
}

function validateResponses(request: RunRequest): void {
  const hasMedia = request.messages.some((message) => message.role === 'user' &&
    message.content.some((part) => (part.type === 'audio' || part.type === 'video') && 'file_id' in part))
  const long = (request.limits.timeout_ms ?? 0) > LIMIT_CAPS.timeout_ms
  for (const [index, llm] of request.llm_chain.entries()) inEntry(request, index, () => {
    const options = llm.openai_responses
    const astra = llm.provider === 'openai' && ASTRA.test(llm.model)
    const reject = (message: string): never => { throw new EngineError('bad_request', message) }
    if (hasMedia && (!options || !astra || !llm.api_key || request.llm_chain.length !== 1)) {
      reject('Audio and video require a single GPT-6.3 Astra Responses candidate with a request API key')
    }
    if (!options) return
    if (llm.provider !== 'openai') reject('llm.openai_responses requires provider openai')
    if (llm.params.stop || llm.params.seed != null) reject('Responses does not support stop or seed')
    if ((request.limits.max_tokens ?? 16) < 16) reject('Responses requires limits.max_tokens of at least 16')
    if (options.reasoning_effort && llm.params.thinking) reject('Specify reasoning_effort or thinking')
    if (astra && (options.reasoning_mode === 'pro' || options.service_tier === 'ultrafast')) {
      reject('GPT-6.3 Astra supports Standard reasoning and does not support Ultrafast')
    }
    if (options.completion_window && (!options.background && !options.persistent ||
        options.completion_window !== 'soonest' && options.service_tier && options.service_tier !== 'default')) {
      reject('Completion windows require background mode and discounted windows require the default tier')
    }
    if (astra && (options.reasoning_effort === 'none' || options.reasoning_effort === 'minimal')) {
      reject('GPT-6.3 Astra supports reasoning effort low through max')
    }
    if (options.persistent && (!astra || options.reasoning_effort || llm.params.thinking || options.background === false)) {
      reject('Persistent reasoning requires GPT-6.3 Astra, background mode and no fixed reasoning effort')
    }
    if (options.persistent && (request.llm_chain.length !== 1 || request.tools.some((tool) => tool.effect === 'write') ||
        (request.output_checks?.length ?? 0) > 0)) {
      reject('Persistent reasoning requires a single candidate without write tools or output checks')
    }
    if (options.json_schema && ((request.output_checks?.length ?? 0) > 0 || request.llm_chain.length !== 1)) {
      reject('OpenAI structured output requires a single candidate without output checks')
    }
    if (options.json_schema && (options.json_schema.schema.type !== 'object' ||
        options.json_schema.schema.additionalProperties !== false)) {
      reject('OpenAI structured output requires a strict JSON object schema')
    }
    const hosted = options.hosted_tools ?? []
    const kinds = new Set(hosted.map((tool) => tool.type))
    if (kinds.size !== hosted.length || Boolean(hosted.length) !== Boolean(options.max_hosted_tool_calls)) {
      reject('Hosted tools require distinct types and max_hosted_tool_calls')
    }
    if (hosted.length && request.llm_chain.length !== 1) reject('Hosted tools require a single Responses candidate')
    if (kinds.has('file_search') && !llm.api_key) reject('File search requires a request API key')
    if (request.limits.max_cost != null && (hasMedia || hosted.length > 0 || options.persistent || options.compact_threshold != null)) {
      reject('max_cost is unavailable with Responses media, hosted tools, persistent reasoning or compaction')
    }
    if (long && (options.background || options.persistent) &&
        (request.wait || !request.callback || request.llm_chain.length !== 1)) {
      reject('Long Responses runs require one candidate, wait false and a callback')
    }
  })
}

function usesGeminiMedia(request: RunRequest): boolean {
  return request.messages.some((message) => message.role === 'user' &&
    message.content.some((part) => 'source' in part && part.source.provider === 'gemini'))
}

function validateNativeProviders(request: RunRequest): void {
  const media = usesGeminiMedia(request)
  const long = (request.limits.timeout_ms ?? 0) > LIMIT_CAPS.timeout_ms
  const outputChecks = (request.output_checks?.length ?? 0) > 0
  for (const [index, llm] of request.llm_chain.entries()) inEntry(request, index, () => {
    const gemini = llm.gemini_interactions
    const claude = llm.anthropic_messages
    const reject = (message: string): never => { throw new EngineError('bad_request', message) }
    if (gemini && llm.provider !== 'gemini') reject('llm.gemini_interactions requires provider gemini')
    if (claude && llm.provider !== 'anthropic') reject('llm.anthropic_messages requires provider anthropic')
    if (media && (llm.provider !== 'gemini' || !llm.api_key || request.llm_chain.length !== 1)) {
      reject('Gemini audio and video require one Gemini candidate with a request API key')
    }
    const hosted = gemini?.hosted_tools ?? claude?.hosted_tools ?? []
    const hostedBudget = gemini?.max_hosted_steps ?? claude?.max_hosted_steps
    const format = gemini?.json_schema ?? claude?.json_schema
    if (Boolean(hosted.length) !== Boolean(hostedBudget) || new Set(hosted).size !== hosted.length) {
      reject('Native hosted tools require distinct tools and max_hosted_steps')
    }
    if ((gemini?.background || gemini?.state === 'provider' || claude?.thread || claude?.task_budget_tokens ||
        format || hosted.length) && request.llm_chain.length !== 1) {
      reject('This provider mode requires a single candidate')
    }
    if (format && (outputChecks || hosted.length > 0)) reject('Native structured output cannot be combined with output checks or hosted tools')
    if (hosted.length && (llm.pricing || request.limits.max_cost != null || outputChecks)) {
      reject('Native hosted tools cannot be combined with pricing, max_cost or output checks')
    }
    if (media && request.limits.max_cost != null) reject('max_cost is unavailable with Gemini audio or video')
    if (llm.provider === 'gemini') {
      if (llm.params.thinking || llm.params.seed !== undefined) reject('Gemini uses thinking_level and does not accept seed')
      if (outputChecks) reject('Gemini uses native json_schema instead of output_checks in this release')
      if ((media || gemini?.background || gemini?.thinking_level || gemini?.thinking_summary || hosted.length || format)
          && !knownGeminiModel(llm.model)) reject('These Gemini options require a supported model profile')
      if (gemini?.background && gemini.state === 'client') reject('Gemini background mode requires provider state')
      if (gemini?.background && long && (request.wait || !request.callback)) reject('Long Gemini runs require wait false and a callback')
      if (gemini?.background && request.tools.some((tool) => tool.effect === 'write')) {
        reject('Gemini background mode excludes write tools')
      }
      if (gemini?.thinking_level === 'minimal') {
        reject('This Gemini model profile does not support minimal thinking')
      }
      if (gemini?.thinking_level === 'xhigh' && llm.model !== 'gemini-4-hydrogen' && llm.model !== 'gemini-4-neon') {
        reject('This Gemini model profile does not support xhigh thinking')
      }
    }
    if (claude) {
      if ((claude.thread || claude.task_budget_tokens || format || hosted.length) && !knownClaudeExtensionModel(llm.model)) {
        reject('These Claude options require a supported model profile')
      }
      if (claude.task_budget_tokens && (claude.thread || outputChecks || hosted.length ||
          request.tools.some((tool) => tool.effect === 'write'))) {
        reject('Claude task budgets exclude threads, output checks, hosted tools and write tools')
      }
      if ((claude.thread && outputChecks) || (hosted.length && (claude.thread || request.tools.length || usesSkills(request)))) {
        reject('Claude threads exclude output checks and hosted tools cannot be mixed with HTTP tools or threads')
      }
      if (claude.max_search_uses && !claude.hosted_tools?.includes('web_search')) reject('max_search_uses requires web_search')
      if (claude.max_fetch_uses && !claude.hosted_tools?.includes('web_fetch')) reject('max_fetch_uses requires web_fetch')
    }
  })
}

const KNOWN_PARAMS = new Set(['temperature', 'top_p', 'stop', 'seed', 'thinking', 'cache'])

function warnUnknownParams(llm: Llm): void {
  const unknown = Object.keys(llm.params).filter((k) => !KNOWN_PARAMS.has(k))
  if (unknown.length > 0) {
    log.warn('llm_params_unknown', { params: unknown, provider: llm.provider })
    for (const key of unknown) delete (llm.params as Record<string, unknown>)[key]
  }
}

/** A refusal about one entry of an `llm` array names it: `llm.2: …` (SPEC §9.5). */
function inEntry<T>(request: RunRequest, index: number, check: () => T): T {
  try {
    return check()
  } catch (err) {
    if (!request.llm_is_array || !(err instanceof EngineError)) throw err
    throw new EngineError(err.code, `llm.${index}: ${err.message}`, err.details)
  }
}

/** usage.cost is one sum over the whole chain (SPEC §9.5): one currency. */
function assertSameCurrency(chain: readonly Llm[]): void {
  const currencies = new Set(chain.flatMap((llm) => (llm.pricing ? [llm.pricing.currency] : [])))
  if (currencies.size > 1) {
    throw new EngineError('bad_request', `llm[].pricing.currency must be the same for every entry, got ${[...currencies].join(', ')}`)
  }
}

/**
 * Defaults and server caps; the request can only tighten them (SPEC §10). With an `llm` chain
 * `providerMaxTokens` is the largest cap of the chain; each attempt is clamped to its own (§9.5).
 */
export function resolveLimits(request: RunRequest, providerMaxTokens: number): Limits {
  const input = request.limits
  const responses = request.llm_chain.length === 1 ? request.llm_chain[0]?.openai_responses : undefined
  const backgroundGemini = request.llm_chain.length === 1 && request.llm_chain[0]?.gemini_interactions?.background
  const timeoutCap = responses?.background || responses?.persistent || backgroundGemini ? LONG_RUN_TIMEOUT : LIMIT_CAPS.timeout_ms
  const totalCap = usesGeminiMedia(request) ? GEMINI_MEDIA_TOTAL_CAP : LIMIT_CAPS.max_total_tokens
  const limits: Limits = {
    max_steps: Math.min(input.max_steps ?? LIMIT_DEFAULTS.max_steps, LIMIT_CAPS.max_steps),
    max_tokens: Math.min(input.max_tokens ?? LIMIT_DEFAULTS.max_tokens, providerMaxTokens),
    max_tool_calls: Math.min(
      input.max_tool_calls ?? LIMIT_DEFAULTS.max_tool_calls,
      LIMIT_CAPS.max_tool_calls,
    ),
    max_total_tokens: Math.min(
      input.max_total_tokens ?? LIMIT_DEFAULTS.max_total_tokens,
      totalCap,
    ),
    timeout_ms: Math.min(input.timeout_ms ?? LIMIT_DEFAULTS.timeout_ms, timeoutCap),
    tool_result_max_bytes: Math.min(
      input.tool_result_max_bytes ?? LIMIT_DEFAULTS.tool_result_max_bytes,
      LIMIT_CAPS.tool_result_max_bytes,
    ),
    final_answer: input.final_answer !== false,
    max_repeated_calls: Math.min(input.max_repeated_calls ?? 1, LIMIT_CAPS.max_repeated_calls),
    ...(input.max_presentations != null ? { max_presentations: input.max_presentations } : {}),
  }
  // max_cost works only with pricing (SPEC §8.3)
  // with a chain, every entry needs a price: an unpriced attempt would spend outside the budget (SPEC §9.5)
  if (input.max_cost != null) {
    if (request.llm_chain.every((llm) => llm.pricing)) limits.max_cost = input.max_cost
    else log.warn('max_cost_ignored', { reason: 'max_cost without llm.pricing — the limit is ignored' })
  }
  return limits
}
