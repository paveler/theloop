/** Shared wire primitives for adapters that own a single provider attempt. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { APICallError } from 'ai'
import { EventSourceParserStream, readResponseWithSizeLimit } from '@ai-sdk/provider-utils'
import type { AssistantPart, NativeProviderOutput } from '../contracts.js'
import { sha256 } from '../ids.js'
import { redactSecrets } from '../log.js'

export type Wire = Record<string, unknown>
export const MAX_WIRE_BYTES = 16 * 1024 * 1024
const MAX_REPLAY = 262_144

export function object(value: unknown): Wire | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Wire : undefined
}

export function records(value: unknown): Wire[] {
  return Array.isArray(value) ? value.flatMap<Wire>((entry) => object(entry) ?? []) : []
}

export function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function uint(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Sort keys when comparing signed client-owned data. Preserve array and wire block order. */
export function fingerprint(value: unknown): string {
  return sha256(JSON.stringify(value, (_key, item: unknown) => {
    const row = object(item)
    return row ? Object.fromEntries(Object.keys(row).sort().map((key) => [key, row[key]])) : item
  }))
}

export function visibleParts(parts: readonly AssistantPart[]): unknown[] {
  return parts.flatMap<unknown>((part) => {
    if (part.type === 'text' && part.text) return [{ type: part.type, text: part.text }]
    if (part.type === 'tool_call') return [{ type: part.type, id: part.call_id, name: part.tool, input: part.args }]
    return []
  })
}

export interface ReplayData {
  prefix: string
  visible: string
  blocks: Wire[]
  id?: string
  settings?: string
}

/** A replay handle authenticates inputs and exact output blocks without a server-side registry. */
export class ProviderReplay {
  private readonly key: Buffer

  constructor(secret: string, scope: readonly string[]) {
    this.key = createHmac('sha256', secret).update(JSON.stringify(['provider-replay-v1', ...scope])).digest()
  }

  private tag(data: string): Buffer {
    return createHmac('sha256', this.key).update(data).digest()
  }

  seal(data: ReplayData): string | undefined {
    const raw = JSON.stringify(data)
    if (redactSecrets(raw) !== raw) return undefined
    const encoded = Buffer.from(raw).toString('base64url')
    if (encoded.length + 47 > MAX_REPLAY) return undefined
    return `1.${encoded}.${this.tag(encoded).toString('base64url')}`
  }

  read(value: unknown, prefix: string, visible: string): ReplayData | undefined {
    if (typeof value !== 'string' || value.length > MAX_REPLAY) return undefined
    const [version, data, tag, extra] = value.split('.')
    if (version !== '1' || !data || !tag || extra !== undefined) return undefined
    const signature = Buffer.from(tag, 'base64url')
    if (signature.length !== 32 || !timingSafeEqual(signature, this.tag(data))) return undefined
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as ReplayData
    return parsed.prefix === prefix && parsed.visible === visible ? parsed : undefined
  }
}

export class ProviderWire {
  constructor(
    private readonly base: string,
    private readonly headers: Readonly<Record<string, string>>,
    private readonly fetcher: typeof fetch,
  ) {}

  async request(path: string, method: 'GET' | 'POST', signal: AbortSignal, body?: Wire, headers?: Record<string, string>): Promise<Response> {
    const url = this.base + path
    const response = await this.fetcher(url, {
      method, signal,
      headers: { ...this.headers, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (!response.ok) {
      const bytes = await readResponseWithSizeLimit({ response, url, maxBytes: 16_384 }).catch(() => undefined)
      throw new APICallError({
        message: 'Provider request failed', url, requestBodyValues: undefined, statusCode: response.status,
        responseHeaders: Object.fromEntries(response.headers),
        responseBody: bytes ? new TextDecoder().decode(bytes) : undefined,
      })
    }
    return response
  }
}

export async function readWire(response: Response): Promise<Wire> {
  const bytes = await readResponseWithSizeLimit({ response, url: response.url, maxBytes: MAX_WIRE_BYTES })
  const value = object(JSON.parse(new TextDecoder().decode(bytes)))
  if (!value) throw new Error('Invalid provider response')
  return value
}

/** The consumer must return only at an authoritative terminal event. */
export async function readEvents<T>(response: Response, accept: (event: Wire) => T | undefined): Promise<T> {
  if (!response.body) throw new Error('Missing provider event stream')
  const decoder = new TextDecoder()
  let received = 0
  const reader = response.body
    .pipeThrough(new TransformStream<Uint8Array, string>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > MAX_WIRE_BYTES) throw new Error('Provider stream exceeds the size limit')
        controller.enqueue(decoder.decode(chunk, { stream: true }))
      },
      flush(controller) { controller.enqueue(decoder.decode()) },
    }))
    .pipeThrough(new EventSourceParserStream())
    .getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || value.data === '[DONE]') throw new Error('Provider stream ended without a terminal event')
      const row = object(JSON.parse(value.data))
      if (!row) throw new Error('Invalid provider stream event')
      const result = accept(row)
      if (result !== undefined) return result
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export function citation(value: Wire): NonNullable<NativeProviderOutput['sources']>[number] | undefined {
  const title = redactSecrets(string(value.title)).slice(0, 512)
  const url = redactSecrets(string(value.url)).slice(0, 2048)
  const file = redactSecrets(string(value.file_id)).slice(0, 256)
  if (/^https?:\/\//i.test(url)) return { type: 'url', url, ...(title ? { title } : {}) }
  if (file) return { type: 'file', file_id: file, ...(title ? { title } : {}) }
  return undefined
}
