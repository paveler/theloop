/**
 * Server-side provider allowlist (SPEC §9.1). The harness passes provider + model;
 * kind, the built-in base_url, the env key name, capabilities (§9.2), hard caps (§10) and
 * context window profiles (§5.1) live only here.
 *
 * The model is an arbitrary string; the provider itself validates it (SPEC §4.2).
 */
import type { ProviderId } from '../contracts.js'

export interface ProviderCapabilities {
  /** Whether it can return several tool calls in one turn (SPEC §6.3, §9.2). */
  parallel_tools: boolean
  /** Whether usage arrives in the stream; if not, usage is estimated (SPEC §8.2). */
  usage_in_stream: boolean
}

export interface ProviderEntry {
  kind: 'anthropic' | 'openai-compatible' | 'gemini'
  /** Built-in base_url; null for openai-compatible, which takes it from the request. */
  baseUrl: string | null
  /** Key name in Config.providerKeys; null means env keys do not apply. */
  envKey: string | null
  capabilities: ProviderCapabilities
  /** Per-provider ceiling for limits.max_tokens (SPEC §10). */
  maxTokensCap: number
  /** Send stream_options.include_usage (OpenAI dialect). */
  includeUsage: boolean
  /**
   * The provider honors tool_choice: none. If not, such steps (§5.4, §6.7) send no tools
   * at all: glm-5.3-flash calls tools even with none (verified live).
   */
  honorsToolChoiceNone: boolean
  /**
   * Session header under which the provider keeps the prompt cache. Without it GigaChat
   * caches only the prefix common to all requests, not the conversation history (SPEC §9.1).
   */
  sessionHeader?: string
  /**
   * Thinking blocks arrive without a signature (only an empty one in content_block_start, which
   * the Anthropic adapter does not read), yet must go back in the history of a tool loop. A
   * closed block is stored with an empty signature, or the adapter drops it (SPEC §5.2).
   */
  unsignedThinking?: boolean
}

export const PROVIDERS: Record<ProviderId, ProviderEntry> = {
  anthropic: {
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    envKey: 'anthropic',
    capabilities: { parallel_tools: true, usage_in_stream: true },
    maxTokensCap: 32_000,
    includeUsage: false,
    honorsToolChoiceNone: true,
  },
  gemini: {
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    envKey: 'gemini',
    capabilities: { parallel_tools: true, usage_in_stream: true },
    maxTokensCap: 65_536,
    includeUsage: false,
    honorsToolChoiceNone: true,
  },
  openai: {
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'openai',
    capabilities: { parallel_tools: true, usage_in_stream: true },
    maxTokensCap: 32_000,
    includeUsage: true,
    honorsToolChoiceNone: true,
  },
  openrouter: {
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'openrouter',
    // Parallel tool support varies with the routed model (§9.2).
    capabilities: { parallel_tools: false, usage_in_stream: true },
    maxTokensCap: 32_000,
    includeUsage: true,
    honorsToolChoiceNone: true,
  },
  deepseek: {
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'deepseek',
    capabilities: { parallel_tools: true, usage_in_stream: true },
    maxTokensCap: 8_192,
    includeUsage: true,
    honorsToolChoiceNone: true,
  },
  glm: {
    kind: 'openai-compatible',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    envKey: 'glm',
    // verified live on 4.7, 5.3, 5.3-flash: three tool_calls per turn, usage in the final chunk
    capabilities: { parallel_tools: true, usage_in_stream: true },
    // thinking counts toward max_tokens; on 5.3 it cannot be disabled (SPEC §9.3)
    maxTokensCap: 64_000,
    includeUsage: true,
    honorsToolChoiceNone: false,
  },
  gigachat: {
    kind: 'openai-compatible',
    baseUrl: 'https://gigachat.devices.sberbank.ru/api/v1',
    envKey: 'gigachat',
    capabilities: { parallel_tools: false, usage_in_stream: true },
    maxTokensCap: 8_192,
    includeUsage: false,
    honorsToolChoiceNone: true,
    sessionHeader: 'X-Session-ID',
  },
  minimax: {
    // Anthropic-compatible API, the one MiniMax recommends: signed thinking blocks
    // (interleaved thinking between tools), cache_control, Anthropic-style usage (SPEC §9.1)
    kind: 'anthropic',
    baseUrl: 'https://api.minimax.io/anthropic/v1',
    envKey: 'minimax',
    capabilities: { parallel_tools: true, usage_in_stream: true },
    // thinking counts toward max_tokens and M2.x always think, so the ceiling is above Anthropic's
    maxTokensCap: 64_000,
    includeUsage: false,
    honorsToolChoiceNone: true,
  },
  kimi: {
    // Anthropic-compatible API (SPEC §9.1): K3 always thinks, and the thinking blocks must
    // come back in the history of a tool loop.
    // Only the K3 line is served there (kimi-k3, kimi-k3.1-pro, -highspeed)
    kind: 'anthropic',
    unsignedThinking: true,
    baseUrl: 'https://api.moonshot.ai/anthropic/v1',
    envKey: 'kimi',
    // verified live: two tool_use per turn, Anthropic-style usage with cache read / write
    capabilities: { parallel_tools: true, usage_in_stream: true },
    // thinking counts toward max_tokens and cannot be disabled
    maxTokensCap: 64_000,
    includeUsage: false,
    honorsToolChoiceNone: true,
  },
  endpoint: {
    // a placeholder: the operator's LLM_ENDPOINT_<NAME>_* defines everything (SPEC §9.1)
    kind: 'openai-compatible',
    baseUrl: null,
    envKey: null,
    capabilities: { parallel_tools: false, usage_in_stream: false },
    maxTokensCap: 32_000,
    includeUsage: true,
    honorsToolChoiceNone: true,
  },
  'openai-compatible': {
    kind: 'openai-compatible',
    baseUrl: null, // from the request; env keys are never used with it (SPEC §9.1)
    envKey: null,
    capabilities: { parallel_tools: false, usage_in_stream: false }, // conservative default
    maxTokensCap: 32_000,
    includeUsage: true,
    honorsToolChoiceNone: true,
  },
}

/** Context window profiles by model name (SPEC §5.1). */
const CONTEXT_PROFILES: Array<[RegExp, number]> = [
  // 200k: Claude 3, Opus / Sonnet 4.0 (incl. the dated ids), Opus 4.1, Opus / Sonnet / Haiku 4.5;
  // 1M by default from Opus / Sonnet 4.6 and Haiku 5.5 on
  [/^claude-3/i, 200_000],
  [/^claude-(opus|sonnet)-4-\d{8}/i, 200_000],
  [/^claude-(opus|sonnet|haiku)-4-[015](?!\d)/i, 200_000],
  [/^claude-/i, 1_000_000],
  [/^gpt-5/i, 400_000],
  [/^gpt-4\.1/i, 1_047_576],
  [/^gpt-/i, 128_000],
  [/^o[13]/i, 200_000],
  [/^deepseek-/i, 65_536],
  [/^glm-5\.([2-9]|\d{2,})/i, 1_000_000], // 5.2, 5.3, 5.3-flash*
  [/^glm-5/i, 200_000],
  [/^glm-4\.[67]($|-)/i, 200_000], // 4.6, 4.7, 4.7-flash*; not 4.6v
  [/^glm-/i, 128_000],
  [/^gigachat/i, 32_000],
  [/^minimax-m3/i, 1_000_000],
  [/^minimax-m2/i, 204_800],
  [/^kimi-k3/i, 1_048_576],
]

// OpenRouter publishes per-slug context_length. Routes can differ from direct models (§5.1).
const OPENROUTER_WINDOWS = new Map<string, number>([
  ['openai/gpt-4o', 128_000],
  ['openai/gpt-4.1', 1_047_576],
  ['openai/gpt-4.1-mini', 1_047_576],
  ['openai/gpt-5', 400_000],
  ['anthropic/claude-opus-4.5', 200_000],
  ['anthropic/claude-sonnet-4.5', 1_000_000],
])

export function contextWindowFor(model: string, fallback: number, provider?: ProviderId): number {
  if (provider === 'openrouter') return OPENROUTER_WINDOWS.get(model) ?? fallback
  for (const [re, size] of CONTEXT_PROFILES) if (re.test(model)) return size
  return fallback
}

export function providerEntry(id: ProviderId): ProviderEntry {
  return PROVIDERS[id]
}

/** Endpoint kinds by name, for the reasoning owner `endpoint:<name>` (SPEC §5.2, §9.1). */
const ENDPOINT_KINDS = new Map<string, { kind: 'openai' | 'anthropic'; unsigned: boolean }>()

export function registerEndpoints(list: Array<{ name: string; kind: 'openai' | 'anthropic'; unsigned: boolean }>): void {
  ENDPOINT_KINDS.clear()
  for (const e of list) ENDPOINT_KINDS.set(e.name, { kind: e.kind, unsigned: e.unsigned })
}

export const ENDPOINT_OWNER_PREFIX = 'endpoint:'

function endpointOf(owner: string): { name: string; kind: 'openai' | 'anthropic'; unsigned: boolean } | null {
  if (!owner.startsWith(ENDPOINT_OWNER_PREFIX)) return null
  const name = owner.slice(ENDPOINT_OWNER_PREFIX.length)
  const entry = ENDPOINT_KINDS.get(name)
  return entry ? { name, ...entry } : null
}

export function hasUnsignedThinking(provider: string): boolean {
  const endpoint = endpointOf(provider)
  if (endpoint) return endpoint.kind === 'anthropic' && endpoint.unsigned
  return PROVIDERS[provider as ProviderId]?.unsignedThinking === true
}

/**
 * The providerMetadata / providerOptions key in the AI SDK. The Anthropic adapter always
 * writes and reads `anthropic`, openai-compatible uses the name it was created with (= provider).
 * Not to be confused with `reasoning.provider`: for MiniMax it is `minimax` (Kimi: `kimi`), so that its
 * signature never goes to the real Anthropic and vice versa (SPEC §5.2).
 */
export function sdkKeyFor(provider: string): string {
  const endpoint = endpointOf(provider)
  if (endpoint) return endpoint.kind === 'anthropic' ? 'anthropic' : endpoint.name
  return PROVIDERS[provider as ProviderId]?.kind === 'anthropic' ? 'anthropic' : provider
}

/** Built-in base_urls are always allowed for egress (SPEC §11.4). */
export function pinnedProviderHosts(): string[] {
  const hosts = new Set<string>()
  for (const entry of Object.values(PROVIDERS)) {
    if (!entry.baseUrl) continue
    try {
      hosts.add(new URL(entry.baseUrl).hostname)
    } catch {
      /* impossible: base_url is built in */
    }
  }
  hosts.add('ngw.devices.sberbank.ru') // GigaChat OAuth (SPEC §9.1)
  return [...hosts]
}
