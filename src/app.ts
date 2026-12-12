/**
 * HTTP layer (SPEC §4): routes, auth, CORS, body limit, graceful shutdown.
 *
 * Server endpoints use Bearer ENGINE_TOKEN; browser ones (stream / cancel) use the
 * run token from the POST /runs response; tool-result uses the per-call token from result_url.
 */
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import type { Config } from './config.js'
import {
  CONTRACT_VERSION,
  InboxRequestSchema,
  ToolResultBodySchema,
  publicError,
  type RunResult,
} from './contracts.js'
import { EgressClient } from './egress/client.js'
import { EngineError } from './errors.js'
import { newRunId, hashBody, timingSafeEqualStr } from './ids.js'
import { configureAlerts, sendAlert } from './alerts.js'
import { diskJournal, flushJournal, initLogger, log, logBuffer, logContentClasses, classList, logger, bindRunContext, accessLogUrl, registerSecret, holdRunSecrets } from './log.js'
import {
  intersectClasses,
  newLogContext,
  parseClasses,
  requestLogContext,
  NO_CLASSES,
  type LogContext,
} from './log-policy.js'
import { formatLogText, LOG_LEVELS, type LogEntry, type LogLevel, type LogQuery } from './log-buffer.js'
import { buildModel, type ModelFactory } from './providers/factory.js'
import { pinnedProviderHosts, registerEndpoints } from './providers/allowlist.js'
import { configureMetrics, countInbox, countRunStarted, renderMetrics } from './metrics.js'
import { ProviderThrottle } from './providers/throttle.js'
import { RunRegistry, isTerminal, type RunRecord } from './runs/registry.js'
import type { AcceptOutcome } from './runs/inbox.js'
import { startRun } from './runs/runner.js'
import { validateRunRequest } from './runs/validate.js'

const CANCEL_WAIT_MS = 5000
const LOGS_DEFAULT_LIMIT = 1000
const LOGS_MAX_LIMIT = 10_000

export interface EngineDeps {
  config: Config
  egress: EgressClient
  registry: RunRegistry
  modelFactory: ModelFactory
  /** Fires at shutdown step 3: callback delivery gets one last attempt. */
  stopping: AbortSignal
  /** Queue and AIMD concurrency ceiling per provider key (SPEC §11.6). */
  throttle: ProviderThrottle
}

export interface Engine {
  app: Hono
  deps: EngineDeps
  shuttingDown: () => boolean
  shutdown: () => Promise<void>
  version: string
}

export function createEngine(
  config: Config,
  overrides: Partial<Pick<EngineDeps, 'modelFactory' | 'egress' | 'registry'>> = {},
  version = '0.1.0',
): Engine {
  initLogger(config)
  // every credential the engine holds is scrubbed from text it logs or returns (SPEC §9.1)
  for (const value of [
    ...config.engineTokens,
    config.callbackSecret,
    config.metricsToken,
    ...Object.values(config.providerKeys),
    ...Object.values(config.endpoints).map((e) => e.apiKey),
  ]) {
    registerSecret(value)
  }
  const egress = overrides.egress ?? new EgressClient(config)
  // a closed network turns the built-in public hosts off (SPEC §11.4)
  if (config.egressPublicProviders) for (const host of pinnedProviderHosts()) egress.allowHost(host)
  // overrides and endpoints: their exact origin, for the provider purpose only
  for (const url of Object.values(config.providerBaseUrls)) egress.allowProviderOrigin(url)
  if (config.gigachatOAuthUrl) egress.allowProviderOrigin(config.gigachatOAuthUrl)
  for (const ep of Object.values(config.endpoints)) egress.allowProviderOrigin(ep.url)
  registerEndpoints(
    Object.values(config.endpoints).map((e) => ({ name: e.name, kind: e.kind, unsigned: e.reasoning === 'unsigned' })),
  )
  const registry = overrides.registry ?? new RunRegistry(config)
  registry.startSweeper()
  configureAlerts(
    config.errorWebhookUrl
      ? { url: config.errorWebhookUrl, secret: config.callbackSecret, egress, version }
      : null,
  )

  const stopping = new AbortController()
  const deps: EngineDeps = {
    config,
    egress,
    registry,
    modelFactory: overrides.modelFactory ?? buildModel,
    stopping: stopping.signal,
    throttle: new ProviderThrottle(config.providerThrottle),
  }

  let shuttingDown = false
  const startedAt = Date.now()
  configureMetrics({
    maxModels: config.metricsMaxModels,
    gauges: {
      runsActive: () => registry.activeCount,
      runsRetained: () => registry.retainedCount,
      queues: () => deps.throttle.snapshot().limiters.map((l) => ({ provider: l.provider, active: l.active, queued: l.queued })),
      journal: () => {
        const stats = logBuffer().stats()
        return { memoryBytes: stats.bytes, memoryDropped: stats.dropped, diskBytes: diskJournal()?.sizeBytes() ?? null }
      },
    },
  })
  const app = new Hono()

  if (config.allowedOrigins.length > 0) {
    app.use(
      '/runs/*',
      cors({
        origin: config.allowedOrigins,
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowHeaders: ['Content-Type', 'Authorization', 'Last-Event-ID'],
        maxAge: 600,
      }),
    )
  }

  // access log: the query token is not written (SPEC §12.2); stdout only, not the journal
  app.use('*', async (c, next) => {
    const started = Date.now()
    await next()
    logger().debug(
      {
        method: c.req.method,
        url: accessLogUrl(new URL(c.req.url).pathname, new URL(c.req.url).search),
        status: c.res.status,
        duration_ms: Date.now() - started,
      },
      'http_request',
    )
  })

  app.onError((err, c) => {
    if (err instanceof EngineError) {
      return c.json(err.toBody(), err.status as never)
    }
    // the request's logging ceiling survives into error handling (SPEC §12.5)
    const report = () => {
      log.error('unhandled_error', {
        method: c.req.method,
        path: accessLogUrl(c.req.path, ''),
        err: String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
      sendAlert('unhandled_error', { path: accessLogUrl(c.req.path, ''), error: { message: String(err).slice(0, 512) } })
    }
    const requestCtx = requestContexts.get(c.req.raw)
    if (requestCtx) requestLogContext.run(requestCtx, report)
    else report()
    return c.json(
      { error: { code: 'internal_error', message: 'internal error', retriable: false } },
      500,
    )
  })

  /* --------------------------------------------------------------- health */

  app.get('/health', (c) => {
    // HEALTH_DETAILS=0: ok / shutting_down only, unless the caller holds ENGINE_TOKEN (SPEC §4.7)
    if (!config.healthDetails && !matchesEngineToken(c.req.header('authorization'), config)) {
      return c.json({ ok: true, shutting_down: shuttingDown })
    }
    return c.json({
      ok: true,
      version,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      active_runs: registry.activeCount,
      retained_runs: registry.retainedCount,
      shutting_down: shuttingDown,
      // provider queue: AIMD ceiling, busy slots, waiters (SPEC §4.7, §11.6)
      provider_throttle: deps.throttle.snapshot(),
    })
  })

  /* -------------------------------------------------------------- metrics */

  // Prometheus text; its own token, never ENGINE_TOKEN; unset — off (SPEC §4.10)
  app.get('/metrics', (c) => {
    if (!config.metricsToken) throw new EngineError('not_found', 'metrics are off: set METRICS_TOKEN')
    const header = c.req.header('authorization') ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match?.[1] || !timingSafeEqualStr(config.metricsToken, match[1])) {
      throw new EngineError('unauthorized', 'requires Authorization: Bearer <METRICS_TOKEN>')
    }
    return c.text(renderMetrics(), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' })
  })

  /* ---------------------------------------------------------- POST /runs */

  app.post('/runs', async (c) => {
    let raw: unknown
    let ctx = newLogContext(logContentClasses())
    try {
      if (shuttingDown) throw new EngineError('shutting_down', 'engine is shutting down')
      requireEngineToken(c.req.header('authorization'), config)
      raw = await readJsonBody(c.req.raw, config.maxRequestBytes)
      ctx = requestContextFor(raw)
      requestContexts.set(c.req.raw, ctx)
      return await requestLogContext.run(ctx, () => acceptRun(c, raw, ctx))
    } catch (err) {
      // the caller gets the refusal, but the journal needs it too — otherwise "the harness
      // sends, but there is no run" cannot be diagnosed (SPEC §12.4)
      if (err instanceof EngineError) requestLogContext.run(ctx, () => logRunRejected(err, raw))
      throw err
    }
  })

  async function acceptRun(c: Context, raw: unknown, ctx: LogContext): Promise<Response> {
    const validated = validateRunRequest(raw, deps)
    const { request, candidates, limits, sessionId, outputChecks } = validated
    // declared names are identifiers: safe in every logging mode (SPEC §12.5)
    for (const t of request.tools) ctx.declared.add(t.name)
    for (const s of request.skills) ctx.declared.add(s.name)
    for (const o of request.output_checks ?? []) ctx.declared.add(o.fence)

    // idempotency is checked BEFORE the session lock (SPEC §11.2)
    const requestHash = hashBody(raw)
    if (request.idempotency_key) {
      const existing = registry.findByIdempotencyKey(request.idempotency_key)
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new EngineError('idempotency_mismatch', 'same key, different request body', {
            existing_run_id: existing.runId,
          })
        }
        log.info('run_replayed', {
          run_id: existing.runId,
          session_id: existing.sessionId,
          idempotency_key: request.idempotency_key,
          status: existing.status,
        })
        return c.json(runAcceptedBody(existing, config), 200)
      }
    }

    // the session lock is held until ack (SPEC §3.1)
    if (sessionId) {
      const holder = registry.sessionLockHolder(sessionId)
      if (holder) {
        if (!isTerminal(holder.status)) {
          throw new EngineError('session_busy', 'a run is already in progress for this session', {
            active_run_id: holder.runId,
          })
        }
        throw new EngineError('result_pending', 'the previous run result has not been acked', {
          pending_run_id: holder.runId,
        })
      }
    }

    registry.ensureCapacity()

    const record = registry.create({
      runId: newRunId(),
      request,
      requestHash,
      sessionId,
      liveUsage: () => registry.emptyUsage(),
    })
    bindRunContext(record.runId, ctx)
    // what this run may see echoed back: scrubbed from every log and error body (SPEC §9.1, §12.4)
    holdRunSecrets(record.runId, [
      record.token,
      ...request.llm_chain.map((l) => l.api_key),
      ...request.tools.flatMap((t) => Object.values(t.headers ?? {})),
      ...Object.values(request.callback?.headers ?? {}),
    ])
    countRunStarted()

    const running = startRun(record, { request, candidates, limits, outputChecks }, deps).catch((err) => {
      log.error('run_crashed', {
        run_id: record.runId,
        err: String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
      sendAlert('run_crashed', {
        run_id: record.runId,
        session_id: record.sessionId,
        meta: record.meta,
        error: { message: String(err).slice(0, 512) },
      })
    })

    if (request.wait) {
      await running
      const result = record.result
      if (!result) throw new EngineError('internal_error', 'run finished without a result')
      // wait without session_id — no lock, ack is automatic (SPEC §3.1)
      if (!sessionId) registry.ack(record, 'wait')
      return c.json(result as unknown as Record<string, unknown>, 200)
    }

    return c.json(runAcceptedBody(record, config), 202)
  }

  /* --------------------------------------------------------- GET /runs/id */

  app.get('/runs/:id', (c) => {
    requireEngineToken(c.req.header('authorization'), config)
    const run = mustGetRun(registry, c.req.param('id'))

    if (!isTerminal(run.status) || !run.result) {
      return c.json({
        run_id: run.runId,
        status: run.status === 'cancelling' ? 'running' : run.status,
        meta: run.meta,
        timing: { started_at: run.startedAtIso },
        steps: run.steps,
        usage: run.liveUsage(),
        ...(run.inbox.used ? { inbox_pending: run.inbox.pending } : {}),
      })
    }

    return c.json({
      ...(run.result as unknown as Record<string, unknown>),
      acked: run.acked,
      callback: {
        status: run.delivery.status,
        attempts: run.delivery.attempts,
        last_error: run.delivery.lastError,
        next_attempt_at: run.delivery.nextAttemptAt,
      },
    })
  })

  /* -------------------------------------------------- GET /runs/id/stream */

  app.get('/runs/:id/stream', (c) => {
    requireSomeCredential(c.req.header('authorization'), c.req.query('token'), config, RUN_AUTH_MESSAGE)
    const run = mustGetRun(registry, c.req.param('id'))
    authorizeRunAccess(c.req.header('authorization'), c.req.query('token'), run, config)

    const lastEventHeader = c.req.header('last-event-id') ?? c.req.query('last_event_id')
    const lastEventId = lastEventHeader != null && lastEventHeader !== '' ? Number(lastEventHeader) : null
    const stream = run.sse.subscribe(Number.isFinite(lastEventId) ? (lastEventId as number) : null)
    log.debug('sse_subscribe', {
      run_id: run.runId,
      status: run.status,
      last_event_id: Number.isFinite(lastEventId) ? lastEventId : undefined,
    })

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  })

  /* -------------------------------------------------- POST /runs/id/cancel */

  app.post('/runs/:id/cancel', async (c) => {
    requireSomeCredential(c.req.header('authorization'), c.req.query('token'), config, RUN_AUTH_MESSAGE)
    const run = mustGetRun(registry, c.req.param('id'))
    const auth = authorizeRunAccess(c.req.header('authorization'), c.req.query('token'), run, config)

    if (isTerminal(run.status) && run.result) {
      return withNoStore(c.json(resultFor(run.result, auth), 200))
    }

    if (run.status === 'running') {
      run.status = 'cancelling'
      run.abortReason = 'user'
      run.abort.abort(new Error('cancelled_by_user'))
      log.info('cancel', { run_id: run.runId, session_id: run.sessionId, by: auth, step: run.steps })
    }

    const raced = await Promise.race([
      run.terminal.then(() => 'terminal' as const),
      sleep(CANCEL_WAIT_MS).then(() => 'timeout' as const),
    ])

    if (raced === 'terminal' && run.result) {
      return withNoStore(c.json(resultFor(run.result, auth), 200))
    }
    return withNoStore(c.json({ run_id: run.runId, status: 'cancelling' }, 202))
  })

  /* --------------------------------------------- POST /runs/id/tool-result */

  app.post('/runs/:id/tool-result', async (c) => {
    requireSomeCredential(c.req.header('authorization'), c.req.query('token'), config, CALL_AUTH_MESSAGE)
    const id = c.req.param('id')
    const run = id ? registry.get(id) : undefined
    // run deleted or call_id unknown — both are 404 call_not_found (SPEC §4.5)
    if (!run) throw new EngineError('call_not_found', 'run deleted or does not exist')
    const token = c.req.query('token')
    const bearer = c.req.header('authorization')
    const byEngine = bearer != null && matchesEngineToken(bearer, config)
    if (!byEngine) {
      if (!token || !registry.callByToken(run, token)) {
        throw new EngineError('unauthorized', CALL_AUTH_MESSAGE)
      }
    }

    const raw = await readJsonBody(c.req.raw, config.maxRequestBytes)
    const parsed = ToolResultBodySchema.safeParse(raw)
    if (!parsed.success) throw new EngineError('bad_request', 'invalid tool-result body')

    if (!byEngine) {
      const call = registry.callByToken(run, token!)
      if (!call || call.callId !== parsed.data.call_id) {
        throw new EngineError('unauthorized', 'token does not belong to this call_id')
      }
    }

    const outcome = registry.submitToolResult(run, parsed.data)
    return withNoStore(c.json(outcome, 200))
  })

  /* ----------------------------------------------------- POST /runs/id/ack */

  app.post('/runs/:id/ack', (c) => {
    requireEngineToken(c.req.header('authorization'), config)
    const run = mustGetRun(registry, c.req.param('id'))
    if (!isTerminal(run.status)) throw new EngineError('not_finished', 'run has not finished yet')
    registry.ack(run, 'endpoint')
    return c.json({ acked: true }, 200)
  })

  /* ------------------------------------------------ POST /runs/id/messages */

  // the run inbox (SPEC §4.11): ENGINE_TOKEN only — it changes the run's history
  app.post('/runs/:id/messages', async (c) => {
    requireEngineToken(c.req.header('authorization'), config)
    const run = mustGetRun(registry, c.req.param('id'))
    const raw = await readJsonBody(c.req.raw, config.maxRequestBytes)
    const parsed = InboxRequestSchema.safeParse(raw)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new EngineError('bad_request', `invalid inbox body: ${issue ? `${issue.path.join('.')} ${issue.message}`.trim() : 'malformed'}`)
    }
    const body = parsed.data
    // a shutdown closes the inbox like a cancel: nothing new may extend a run that has to end
    const state = isTerminal(run.status) ? 'finished' : run.status === 'cancelling' || shuttingDown ? 'cancelling' : 'open'
    let outcome: AcceptOutcome
    try {
      outcome = run.inbox.accept(body.messages, state)
    } catch (err) {
      if (err instanceof EngineError) {
        log.info('inbox_rejected', { run_id: run.runId, code: err.code, count: body.messages.length })
        countInbox('rejected', body.messages.length)
      }
      throw err
    }
    // a repeat may carry the revision the harness bumped after storing the messages: the last one wins (§4.11)
    if (body.history_revision != null) run.historyRevision = body.history_revision
    if (outcome.kind === 'accepted') {
      log.info(
        'inbox_accepted',
        { run_id: run.runId, ids: outcome.ids, count: outcome.added, history_revision: body.history_revision ?? undefined },
        { messages: body.messages },
      )
      countInbox('accepted', outcome.added)
    } else {
      log.info('inbox_accepted', { run_id: run.runId, ids: outcome.ids, count: 0, duplicate: true })
    }
    return c.json({ accepted: outcome.ids, run_status: 'running', inbox_pending: run.inbox.pending }, 202)
  })

  /* ------------------------------------------------------------------ logs */

  // event journal, memory then disk (SPEC §4.9, §12.4): content only with ENGINE_TOKEN,
  // the same access level as GET /runs/{id} with messages
  app.get('/logs', async (c) => {
    requireEngineToken(c.req.header('authorization'), config)
    const { query, format, read } = parseLogQuery(c.req.query())
    return logsResponse(c, query, format, read)
  })

  app.get('/runs/:id/logs', async (c) => {
    requireEngineToken(c.req.header('authorization'), config)
    const id = c.req.param('id')
    const { query, format, read } = parseLogQuery(c.req.query())
    query.runId = id
    if (query.since == null && !registry.get(id) && !(await runInJournal(id, read.days))) {
      throw new EngineError('run_not_found', 'run not found in the registry or the journal: restarted, evicted, or never existed')
    }
    return logsResponse(c, query, format, read)
  })

  /* -------------------------------------------------------------- shutdown */

  async function shutdown(): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    log.info('shutdown', { active_runs: registry.activeCount })

    const inFlight = [...registry.all()].filter((r) => !isTerminal(r.status))
    if (inFlight.length > 0) {
      await Promise.race([
        Promise.all(inFlight.map((r) => r.terminal)),
        sleep(config.shutdownGraceMs),
      ])
    }

    // from here on callback delivery gets one last attempt of ≤ 2 s: no retries,
    // the pause between attempts is cut short. A run has a single delivery task —
    // finish() starts it, a second one is never started (SPEC §11.1)
    stopping.abort()

    // runs that did not make it — abort, as on cancel
    const stragglers = [...registry.all()].filter((r) => !isTerminal(r.status))
    for (const run of stragglers) {
      run.abortReason = 'shutdown'
      run.status = 'cancelling'
      run.abort.abort(new Error('shutdown'))
    }
    if (stragglers.length > 0) {
      await Promise.race([Promise.all(stragglers.map((r) => r.terminal)), sleep(2000)])
    }

    // undelivered callbacks are not held longer than 2 s: delivery is best-effort,
    // the harness fetches the result via GET at its deadline (SPEC §3, §11.1).
    // GigaChat file deletion fits in the same 2 s (SPEC §5.3)
    await Promise.race([
      Promise.all(
        [...registry.all()].flatMap((r) => [
          r.deliveryPromise ?? Promise.resolve(),
          r.releasePromise ?? Promise.resolve(),
        ]),
      ),
      sleep(2000),
    ])
    registry.stopSweeper()
    flushJournal()
  }

  return { app, deps, shuttingDown: () => shuttingDown, shutdown, version }
}

/* ------------------------------------------------------------- helpers */

/**
 * The request's log context (SPEC §12.5): env classes narrowed by `logging.content`. A
 * `logging` that is present but invalid means `none` for the refusal that follows.
 */
function requestContextFor(raw: unknown): LogContext {
  const env = logContentClasses()
  const logging = (raw as { logging?: { content?: unknown } } | null)?.logging
  if (logging == null) return newLogContext(env)
  const content = typeof logging === 'object' ? logging.content : undefined
  try {
    if (typeof content !== 'string' && !Array.isArray(content)) throw new Error('logging.content')
    if (Array.isArray(content) && content.some((c) => typeof c !== 'string')) throw new Error('logging.content')
    return newLogContext(intersectClasses(env, parseClasses(content as string | string[])))
  } catch {
    return newLogContext(NO_CLASSES)
  }
}

/** POST /runs request → its log context, for Hono's onError after the request scope ended. */
const requestContexts = new WeakMap<Request, LogContext>()

function logRunRejected(err: EngineError, raw: unknown): void {
  const body = (raw ?? {}) as {
    llm?: { provider?: unknown; model?: unknown }
    meta?: { session_id?: unknown }
    idempotency_key?: unknown
    messages?: unknown
  }
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined)
  log.warn('run_rejected', {
    session_id: str(body.meta?.session_id),
    http_status: err.status,
    code: err.code,
    message: err.message,
    ...(Object.keys(err.details).length > 0 ? { details: err.details } : {}),
    idempotency_key: str(body.idempotency_key),
    provider: str(body.llm?.provider),
    model: str(body.llm?.model),
    messages: Array.isArray(body.messages) ? body.messages.length : undefined,
  })
}

/** How a journal read resolves: prompt texts inlined or hashes only, and how many day files to scan. */
interface LogRead {
  inlinePrompts: boolean
  days: number | undefined
}

function parseLogQuery(q: Record<string, string>): { query: LogQuery; format: 'json' | 'text'; read: LogRead } {
  const level = q.level || undefined
  if (level && !(LOG_LEVELS as readonly string[]).includes(level)) {
    throw new EngineError('bad_request', `level: one of ${LOG_LEVELS.join(', ')}`)
  }
  const since = q.since ? Number(q.since) : undefined
  if (since != null && (!Number.isInteger(since) || since < 0)) {
    throw new EngineError('bad_request', 'since: integer ≥ 0 — seq of the last seen entry')
  }
  const limit = q.limit ? Number(q.limit) : LOGS_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1) throw new EngineError('bad_request', 'limit: integer ≥ 1')
  const format = q.format || 'json'
  if (format !== 'json' && format !== 'text') throw new EngineError('bad_request', 'format: json or text')
  const inline = q.inline_prompts || 'true'
  if (inline !== 'true' && inline !== 'false') throw new EngineError('bad_request', 'inline_prompts: true or false')
  const days = q.days ? Number(q.days) : undefined
  if (days != null && (!Number.isInteger(days) || days < 1)) throw new EngineError('bad_request', 'days: integer ≥ 1')

  return {
    query: {
      runId: q.run_id || undefined,
      sessionId: q.session_id || undefined,
      events: q.event ? q.event.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      minLevel: level as LogLevel | undefined,
      since,
      limit: Math.min(limit, LOGS_MAX_LIMIT),
    },
    format,
    read: { inlinePrompts: inline === 'true', days },
  }
}

async function runInJournal(runId: string, days: number | undefined): Promise<boolean> {
  if (logBuffer().query({ runId, limit: 1 }).entries.length > 0) return true
  const disk = diskJournal()
  if (!disk) return false
  const found = await disk.query({ runId, limit: 1, need: 1, memoryFromSeq: logBuffer().oldestSeq(), days })
  return found.entries.length > 0
}

/**
 * Memory first; the disk journal (§12.4) when memory may not hold the whole range: fewer
 * matches than `limit` and no run_start of the requested run, or a tail whose start was evicted.
 */
async function readJournal(
  query: LogQuery,
  read: LogRead,
): Promise<{ entries: LogEntry[]; truncated: boolean; source: 'memory' | 'disk' | 'mixed' }> {
  const buffer = logBuffer()
  const memory = buffer.query(query)
  const disk = diskJournal()
  const oldest = buffer.oldestSeq()
  const covered =
    !disk ||
    (query.since != null
      ? oldest != null && oldest <= query.since + 1
      : memory.truncated ||
        (query.runId != null && buffer.query({ runId: query.runId, events: ['run_start'], limit: 1 }).entries.length > 0))
  if (covered) return { ...memory, source: 'memory' }

  const need = query.since != null ? query.limit : query.limit - memory.entries.length
  const older = await disk.query({ ...query, need, memoryFromSeq: oldest, days: read.days })
  if (older.entries.length === 0) return { ...memory, source: 'memory' }
  const entries = [...older.entries, ...memory.entries]
  return {
    entries: query.since != null ? entries.slice(0, query.limit) : entries,
    truncated: older.truncated || memory.truncated || entries.length > query.limit,
    source: memory.entries.length > 0 ? 'mixed' : 'disk',
  }
}

/** `content.system_sha256` → `content.system` from memory, else from the entry's day file; copies, never the stored entry. */
async function inlinePrompts(entries: LogEntry[]): Promise<LogEntry[]> {
  const cache = new Map<string, string | undefined>()
  const out: LogEntry[] = []
  for (const entry of entries) {
    const sha = entry.content?.system_sha256
    if (typeof sha !== 'string') {
      out.push(entry)
      continue
    }
    if (!cache.has(sha)) cache.set(sha, logBuffer().blob(sha) ?? (await diskJournal()?.blob(sha, entry.at)))
    const text = cache.get(sha)
    out.push(text === undefined ? entry : { ...entry, content: { system: text, ...entry.content } })
  }
  return out
}

async function logsResponse(c: Context, query: LogQuery, format: 'json' | 'text', read: LogRead): Promise<Response> {
  const buffer = logBuffer()
  const journal = await readJournal(query, read)
  const { truncated, source } = journal
  const entries = read.inlinePrompts ? await inlinePrompts(journal.entries) : journal.entries
  const stats = buffer.stats()
  // with since and truncation — page on from the last returned entry; otherwise everything
  // matched up to last_seq has been returned, and the tail continues from it
  const nextSince = truncated && query.since != null ? entries.at(-1)!.seq : stats.last_seq

  if (format === 'text') {
    const head = truncated
      ? `# showing ${entries.length}, more matched — narrow the filter or page with since=${nextSince}\n`
      : ''
    // what is common to the whole selection goes into the header instead of every line
    const hide = [
      ...(query.runId ? ['run_id'] : []),
      ...(query.runId || query.sessionId ? ['session_id'] : []),
    ]
    const sessionId =
      query.sessionId ?? (query.runId ? entries.find((e) => e.session_id)?.session_id : undefined)
    const scope = [query.runId && `run_id=${query.runId}`, sessionId && `session_id=${sessionId}`].filter(Boolean)
    const title = scope.length > 0 ? `# ${scope.join(' ')}\n` : ''
    const body = entries.length > 0 ? formatLogText(entries, hide) : '# empty\n'
    return withNoStore(c.text(title + head + body))
  }
  return withNoStore(
    c.json({
      entries,
      truncated,
      next_since: nextSince,
      source,
      buffer: { ...stats, content: logContentClasses().size > 0, content_classes: classList(logContentClasses()), disk: diskJournal() !== null },
    }),
  )
}

function runAcceptedBody(run: RunRecord, config: Config): Record<string, unknown> {
  return {
    run_id: run.runId,
    status: isTerminal(run.status) ? run.status : 'running',
    stream_url: `${config.publicUrl}/runs/${run.runId}/stream?token=${run.token}`,
    cancel_url: `${config.publicUrl}/runs/${run.runId}/cancel?token=${run.token}`,
    retention_ms: config.runRetentionMs,
    contract_version: CONTRACT_VERSION,
  }
}

function mustGetRun(registry: RunRegistry, id: string | undefined): RunRecord {
  const run = id ? registry.get(id) : undefined
  if (!run) throw new EngineError('run_not_found', 'run not found or already deleted')
  return run
}

function matchesEngineToken(header: string | undefined, config: Config): boolean {
  if (!header) return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match?.[1]) return false
  return config.engineTokens.some((t) => timingSafeEqualStr(t, match[1]!))
}

function requireEngineToken(header: string | undefined, config: Config): void {
  if (!matchesEngineToken(header, config)) {
    throw new EngineError('unauthorized', 'requires Authorization: Bearer <ENGINE_TOKEN>')
  }
}

type RunAuth = 'engine' | 'run-token'

const RUN_AUTH_MESSAGE = 'requires a run token or Bearer <ENGINE_TOKEN>'
const CALL_AUTH_MESSAGE = 'requires the per-call token from result_url or Bearer'

/**
 * No credential at all → 401 before the run lookup: otherwise 404 vs 401 would tell an
 * anonymous caller whether a run exists. A token is checked against the run after the lookup.
 */
function requireSomeCredential(
  header: string | undefined,
  token: string | undefined,
  config: Config,
  message: string,
): void {
  if (token || matchesEngineToken(header, config)) return
  throw new EngineError('unauthorized', message)
}

function authorizeRunAccess(
  header: string | undefined,
  token: string | undefined,
  run: RunRecord,
  config: Config,
): RunAuth {
  if (matchesEngineToken(header, config)) return 'engine'
  if (token && timingSafeEqualStr(run.token, token)) return 'run-token'
  throw new EngineError('unauthorized', RUN_AUTH_MESSAGE)
}

/**
 * With a run token (browser) `messages` are not returned: they hold tool results and
 * reasoning, which SSE hides behind the stream.expose_* flags (SPEC §6.6). Nor is
 * `error.provider_body`: the provider body may quote the prompt. The browser gets exactly
 * what the done event carries; the full §7 body is ENGINE_TOKEN only.
 */
function resultFor(result: RunResult, auth: RunAuth): Record<string, unknown> {
  if (auth === 'engine') return result as unknown as Record<string, unknown>
  const { messages: _messages, pending_messages: _pending, openai: _openai, provider_output: _providerOutput, error, ...rest } = result
  return { ...rest, error: error ? publicError(error) : null }
}

function withNoStore(res: Response): Response {
  res.headers.set('Cache-Control', 'no-store')
  res.headers.set('Referrer-Policy', 'no-referrer')
  return res
}

/**
 * The body is read as a stream capped at MAX_REQUEST_BYTES: a chunked request without
 * Content-Length must not land in memory whole before the check (SPEC §4).
 */
async function readJsonBody(req: Request, maxBytes: number): Promise<unknown> {
  const declared = req.headers.get('content-length')
  if (declared && Number(declared) > maxBytes) {
    throw new EngineError('payload_too_large', `body exceeds ${maxBytes} bytes`)
  }

  const body = req.body
  let text: string
  if (!body) {
    text = ''
  } else {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new EngineError('payload_too_large', `body exceeds ${maxBytes} bytes`)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock?.()
    }
    text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
  }

  if (text.trim().length === 0) throw new EngineError('bad_request', 'empty request body')
  try {
    return JSON.parse(text)
  } catch {
    throw new EngineError('bad_request', 'body is not valid JSON')
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (typeof t.unref === 'function') t.unref()
  })
}

export type { RunResult }
