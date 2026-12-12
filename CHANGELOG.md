# Changelog

All notable changes to theloop. The contract is versioned separately (`contract_version: "1"`,
[SPEC.md](SPEC.md)); every change below is additive to it. Releases follow semver: no breaking
changes within 1.x.

## v1.8.0 — 2026-12-12

**Gemini Interactions and Claude Messages extensions.** The contract remains version `"1"`.

- Add native Gemini with streamed text and functions, signed thought replay, provider
  background execution, cancellation, and Google Files audio and video.
- Add optional Claude Message Threads and advisory task budgets across tool calls.
- Add native JSON output validation and separately limited hosted tools for both providers.
  Results can carry citations and usage can carry the provider's tool counters.
- Keep HTTP tool execution with theloop and managed agent sessions with the harness.

See [SPEC §9.8](SPEC.md#98-gemini-interactions-and-claude-messages-extensions) and
[RFC 0005](docs/rfcs/0005-gemini-and-claude.md).

## v1.7.0 — 2026-12-12

**The OpenAI Responses release.** GPT-6.3 Astra can work toward one goal across HTTP tool
calls in persistent mode, analyze audio and video from OpenAI Files, and use the larger
Astra context and output limits. The Responses transport is opt-in under contract `"1"`.

- **Persistent reasoning and background jobs.** Poll by response ID, continue the same
  provider deadline after tool results, cancel active jobs, and keep the normal callback.
- **Responses controls.** Stream foreground text and reasoning summaries, request strict
  JSON, choose a supported service tier or reasoning mode, and configure cache retention,
  compaction and background completion windows.
- **Native tools with their own budget.** Enable web search, file search, image generation,
  and Code Interpreter. The full result can include citations and generated assets.
- **Metering and replay.** Record cache-write tiers and provider processing tier. Preserve
  eligible provider history in authenticated replay data returned with assistant messages.

See [SPEC §9.7](SPEC.md#97-openai-responses) for API details and [the design](docs/openai-responses.md)
for the lifecycle and billing decisions.

## v1.6.0 — 2026-11-22

**The run inbox.** A running run can now take new user messages: a follow-up typed while the
model works, or an event from outside (a background job finished, a trigger). The run picks them
up at the next step boundary and answers in the same run. Purely additive: a harness that never
calls the new endpoint sees no change in any body.

### Added

- **`POST /runs/{id}/messages`** (SPEC §4.11). `ENGINE_TOKEN` only; `user` messages with `text`
  and `event` parts, each with the harness's own `id`. Accepted whole or not at all; a repeat with
  the same body is a no-op `202`, the same `id` with another body is `409 inbox_id_mismatch`; a
  finished run answers `409 run_finished` (with `known` ids), a cancelling one `409 run_cancelling`;
  `413 inbox_full` over `MAX_INBOX_MESSAGES` (20) or `MAX_INBOX_BYTES` (256 KiB) per run.
- **Insertion at the step boundary.** Queued messages enter the history at the start of the next
  step with `injected: true`, the harness `id` and `seq`. After a plain `end_turn` with messages
  queued the run takes one more step when steps, time and budget allow; a limit's text-only final
  step takes them before its call (SPEC §10.1 rule 9).
- **`pending_messages`** in the result: accepted messages the run never appended (no step left,
  cancel, timeout, `awaiting_tool`, failure). Every accepted message is in exactly one place.
  `timing.injected` counts the appended ones. Both only when the run accepted inbox messages, and
  never in the run-token projection.
- **`origin_request_id` after an inbox message** is that message's `id` (SPEC §6.1, §6.4), so a
  write requested after a follow-up is a new operation, not a repeat of the original one.
- **`history_revision`** in the inbox body: the result echoes the last one received.
- SSE `message_injected { id, seq }` and `injected: [{ id, seq, text_offset }]` in the snapshot;
  `inbox_pending` in `GET /runs/{id}` while running; journal events `inbox_accepted`,
  `inbox_rejected`, `inbox_consumed`, `inbox_continue`, `inbox_pending`; metric
  `theloop_inbox_messages_total{outcome}`.

### Changed

- A run that goes on after an answer checks every answer with the format gate; `output_checks`
  in the result is the last answer's, one entry per fence (SPEC §5.4, §7).

## v1.5.0 — 2026-11-12

**The on-prem release.** theloop now installs and runs inside a closed network: local and
self-hosted models, internal tools on private addresses, no content in any log, delivery from files.
Everything is opt-in: with no new env set, the engine behaves as v1.4.x, except that
`LOG_BUFFER_CONTENT=0` now removes strictly more (see Changed). Design: [RFC 0004](docs/rfcs/0004-on-prem.md).

### Added

- **Local models and model endpoints** (SPEC §9.6). `LLM_ENDPOINT_<NAME>_*` defines a model server
  — Ollama, vLLM, TGI, llama.cpp, LM Studio, an internal gateway — with its dialect (`openai` /
  `anthropic`), key, context window, caps, thinking mapping, reasoning policy and concurrency; a
  request uses it as `{ "provider": "endpoint", "endpoint": "<name>" }`. Keyless endpoints send no
  credential header at all, and the SDK never falls back to `ANTHROPIC_API_KEY`. Reasoning is owned by
  `endpoint:<name>` and replayed per `_REASONING_REPLAY` (`none` by default, or the `reasoning` field
  current Ollama and vLLM read). One queue per server by default (`_CONCURRENCY_SCOPE`). Usage,
  `llm_used`, `llm_fallbacks` and SSE carry `endpoint`. `npm run smoke:local` checks a live server.
- **Base URL overrides** (SPEC §9.1). `<PROVIDER>_BASE_URL` points a named provider at an on-prem
  installation or a corporate gateway, with the env key; `GIGACHAT_BASE_URL` + `GIGACHAT_OAUTH_URL`
  for an on-prem GigaChat (the token cache is keyed by the OAuth URL too).
- **Private-network egress** (SPEC §11.4). `EGRESS_PRIVATE_CIDRS` opens listed private ranges, with
  DNS pinning kept and IPv4-mapped / NAT64 / 6to4 forms normalized; link-local (incl. cloud metadata),
  unspecified and multicast are refused whatever the env says. Ports in `EGRESS_ALLOWLIST` entries
  (`host:port`). `EGRESS_HTTP_HOSTS` allows plain http for listed hosts (`egress_plaintext` on first
  use). `EGRESS_PUBLIC_PROVIDERS=0` refuses built-in public providers on receipt. Override and
  endpoint origins are allowed for the provider purpose only.
- **Content-free logging** (SPEC §12.5). `LOG_CONTENT` = `all` | `none` | a list of content classes
  (`prompt`, `messages`, `tools`, `model_names`, `external`, `meta`, `urls`); a request narrows it with
  `logging.content`. In strict mode every field of stdout, the memory and disk journals and the error
  webhook goes through a field registry: provider and network error text, callback receiver
  responses, exception messages and stacks, URL paths, invented tool names, `meta` values and
  provider call ids stay out. A canary test covers every sink.
- **`GET /metrics`** (SPEC §4.10): Prometheus text behind its own `METRICS_TOKEN` — runs, provider
  attempts, latency and time to first token, tokens, queues, fallbacks, tools, callbacks, egress
  refusals, journal size; bounded label cardinality.
- **Secrets from files**: every secret env variable has a `_FILE` twin.
- **Held credentials are scrubbed by value.** Every credential the engine holds — env and endpoint
  keys, keys from requests, tool and callback header values, run and call tokens, GigaChat access
  tokens — is removed from every log field, journal entry, alert and provider / tool error body,
  raw or JSON-escaped, whatever it looks like: a server echoing an opaque key in an error no longer
  leaks it.
- **`HEALTH_DETAILS=0`**: unauthenticated `/health` answers `ok` only.
- **Air-gapped delivery** (SPEC §14): releases carry image tarballs for amd64 and arm64, a
  platform-independent Node bundle, a CycloneDX SBOM, third-party licenses and `SHA256SUMS`. The image
  runs as non-root, under an arbitrary uid (OpenShift), on a read-only root filesystem, takes a
  `BASE_IMAGE` build arg and has a `HEALTHCHECK`; the registry image is multi-arch. `deploy/` has a
  compose file with Ollama and a Kubernetes example. A test proves the engine opens no connection
  on its own.

### Changed

- `LOG_BUFFER_CONTENT=0` is now an alias of `LOG_CONTENT=none`: besides event content it removes
  provider and network error text, exception messages, URL paths and `meta` values from every log,
  and from the error webhook.
- URL credentials (`user:password@`) are refused in every egress URL and redacted from every log.

### Fixed

- `error_webhook_failed` journal entries were recorded under the name of the alert that failed
  (`ack_missing`, `run_failed`, …): the alert name went into a field called `event`. It is now `alert`.
- An egress address is classified by its bytes: a 6to4 or NAT64 address carrying a private IPv4
  (`[2002:7f00:1::1]`) and expanded IPv6 spellings of loopback are refused like the address they carry.

## v1.4.1 — 2026-11-07

### Fixed

- **`llm` validation errors say what is wrong** (SPEC §9.5). Since v1.4.0 any mistake in `llm`
  — an array of six models, an entry without `model`, even a single object without `model` —
  came back as `400 bad_request` with a bare `invalid body: llm Invalid input`. The field is
  now parsed by shape, so the refusal names the field and the reason
  (`invalid body: llm.1.model: …`, `llm: an llm array takes at most 5 models, got 6`), and
  refusals about one entry of an array (allowlist, key, images) start with `llm.<index>`.

## v1.4.0 — 2026-11-06

### Added

- **`llm` fallback chain** (SPEC §9.5). `llm` may be an array of 1–5 full `llm` objects. The
  run starts on the first entry; any provider failure before the first content event (auth,
  4xx, 429, 5xx, network, queue timeout, context too large) moves it to the next entry,
  without retrying the failed one; the last entry keeps the usual retries. The switch is
  sticky for the rest of the run. Every entry is validated on receipt. The result carries
  `llm_used` and `llm_fallbacks` (only for array requests); new SSE event `llm_fallback`,
  journal event `llm_fallback`, error-webhook event `llm_fallback` for runs that survived a
  switch, and `llm_fallbacks` in `run_failed`. Each attempt is billed at its own entry's
  price and gets `max_tokens` clamped to its own model's cap. A single `llm` object behaves
  exactly as before.

## v1.3.0 — 2026-10-30

### Added

- **Kimi provider** (`llm.provider: "kimi"`, env `KIMI_API_KEY`, SPEC §9.1). Moonshot AI's
  Anthropic-compatible API, K3 line (`kimi-k3.1-pro`, `-highspeed`, `kimi-k3`, 1M window).
  `params.thinking` maps to `output_config.effort` (`low` / `high` / `max`); without it the
  depth is `low`, since K3 always thinks and the provider default `max` is slow. Sampling is
  not sent (fixed on K3). Kimi thinking blocks are unsigned; the engine stores them with an
  empty signature so they go back in the history of a tool loop.

## v1.2.1 — 2026-10-29

### Fixed

- **An empty answer no longer ends a run silently** (SPEC §10.1 rule 8). The v1.2.0 fallback
  covered only the `max_steps` / `max_tool_calls` final step: a model that went text-only
  after §6.7 disabled tools (a repeat, or two empty results) and then replied with nothing
  ended the run `completed / end_turn` with an empty answer. Now an empty step (no text, no
  tool calls) is dropped and re-asked once without tools, with an ephemeral engine note;
  if that is empty too, the run ends `completed` with a localized fallback and
  `answer_source: "fallback"`. New journal event `empty_answer`, new `step_start` field
  `empty_answer_reask`. `limits.final_answer: false` keeps the old behavior.

## v1.2.0 — 2026-10-28

[RFC 0002](docs/rfcs/0002-final-answer-on-limits-and-disk-journal.md) and
[RFC 0003](docs/rfcs/0003-presentation-invariants.md). Additive to contract `"1"`, with one
default behavior change (`max_steps` / `max_tool_calls`, opt-out below); everything from
RFC 0003 is opt-in.

### Changed

- **A run never ends on `max_steps` / `max_tool_calls` without an answer** (SPEC §10.1).
  The last allowed step goes with `tool_choice: none` and an ephemeral engine note (answer
  with what you have); a refused `max_tool_calls` batch, or a budget used up exactly, makes
  the next step text-only. The model answers → `completed / end_turn` with the new
  `limit_reached`. No answer (empty, a tool call anyway, a provider failure, a budget) →
  `stopped_limit` with a fixed localized fallback as the last assistant message and
  `answer_source: "fallback"`. `limits.final_answer: false` restores the old behavior
  exactly. Harnesses that showed `stopped_limit` as an error should render its answer
  (new obligation H22).
- A model that calls a tool despite `tool_choice: none` is refused by the AI SDK; on the
  final step that attempt is no longer retried.

### Added

- **Journal on disk** (SPEC §12.4, §4.9). `LOG_DIR` turns on daily JSONL files that survive
  restarts; `LOG_RETENTION_DAYS` (7), `LOG_DIR_MAX_BYTES` (2 GB) and
  `LOG_DISK_CONTENT_MAX_CHARS` (200 000) bound them. `GET /logs` reads memory first and
  falls back to disk; the response gains `source: memory | disk | mixed`, the query gains
  `days` and `inline_prompts`. Entries on disk carry `boot_id`.
- **Prompts by hash.** `run_start` stores `system_sha256`; the text is kept once in memory
  and once per day file (`prompt_blob`), and `GET /logs` inlines it back by default.
- **One presentation per run** (SPEC §6.9). `tools[].presents`, `output_checks[].presents`
  and `limits.max_presentations`: presenting calls are admitted in order up to the budget;
  once it is spent, presenting tools are hidden and refused (`tool_calls[].status:
  presentation_limit`) and presenting fences are cut (`output_checks[].status:
  suppressed`). `result.presentations` lists what reached the user.
- **Blocks belong to the final answer** (SPEC §5.4). `output_checks[].interim: "drop"`
  removes blocks of the fence from the text of tool steps, from the stored message and the
  next prompt; SSE `output_check` `dropped`.
- **Configurable repeat tolerance** (SPEC §6.7). `limits.max_repeated_calls` (default 1,
  ceiling 3); `0` disables tools on the first repeat.
- **Grounded values** (SPEC §5.4). `output_checks[].grounded: [{ path, tools }]` requires
  values at a JSON Pointer (with `*`) to come from `ok` results of the listed tools; an
  invented value goes through the normal repair (`outcome: ungrounded` in the journal).
- Journal events `presentation`, `presentation_limit`, `interim_block_dropped`.
- Journal events `final_answer`, `journal_retention`, `journal_pruned`,
  `journal_disk_ephemeral`; `step_start.final_answer_step` with `content.engine_note`;
  `run_done.limit_reached` / `answer_source`.

## v1.1.2 — 2026-10-27

No breaking contract changes. SPEC §6.5 now spells out the cancelled deferred call, and
Appendix A gains H21.

### Fixed

- **Cancel with a deferred call in the batch** (SPEC §6.5). When a write tool had already
  answered `deferred` and a parallel read was still running, cancel left the deferred
  `tool_call` without a tool message, and the next run with that history was refused with
  `unresolved_tool_call`. Every terminal status other than `awaiting_tool` now closes such
  a call with `cancelled`; its `tool_calls[]` entry keeps the `operation_id`, so the
  harness can cancel the operation (new obligation H21).
- **Cancel during an image download** (SPEC §6.5). The aborted download surfaced as
  `image_fetch_failed` and the run ended `failed`; an aborted run now ends by its abort
  reason (`cancelled`, or `failed` / `run_timeout`).
- **Repeated calls and `max_tool_calls`** (SPEC §6.7). The limit was checked before repeats
  were detected, so a repeat could end the run `stopped_limit`. Repeats are not executed
  and no longer count; the model gets `repeated_call` and goes on.
- **Output estimate without provider usage** (SPEC §8.2). Generated tool calls (name and
  arguments) are now counted, not only text and reasoning.
- **Prompt estimate and date lines** (SPEC §5.1, §9.4). The per-message date lines from
  `created_at` were added to the prompt after the estimate, so trimming and
  `max_total_tokens` ran on a smaller number than the prompt actually sent.

### Example harness

- **A new amount updates the pending operation** (SPEC §6.4). "Refund 60 instead of 120"
  created a second operation and left the card for 120 confirmable. The pending comparison
  now matches by the subject (the order); a changed amount updates the operation and bumps
  its version.
- **A callback before the `POST /runs` response** is recorded and applied once the run row
  exists; it used to be lost until recovery.
- **An operation that is already closed** (rejected at registration, executed before a
  replay) continues the conversation at once instead of leaving the session in
  `awaiting_tool`.
- **H21:** a deferred call closed by `cancel` cancels its operation.

### Security

- **Callback diagnostics.** A receiver that echoed the request in its error body could put
  the `CALLBACK_SECRET` value, a `callback.headers` value or a callback query value into
  `last_error`, the event journal and stdout. These values are now redacted wherever they
  occur, raw, JSON-escaped or URL-encoded.

## v1.1.1 — 2026-10-27

No contract changes.

### Fixed

- **Signed Claude thinking after the engine's own edits** (SPEC §9.3). Claude Fable 5.1,
  Opus 5.5, Sonnet 5.5 and Haiku 5.5 bind each thinking block to the exact prefix before it;
  on accounts created on or after 2026-08-31 a replayed block after a change is a `400`.
  Trimming (§5.1) and a user message without `created_at` that lost its current-time line
  (§9.4) are such changes. On those steps the engine now sends
  `block_binding: { prefix_mismatch_behavior: "drop_block" }`: the provider drops the stale
  blocks and the run goes on. Drops are journaled as `thinking_blocks_dropped`.
- **Claude context window: 1M.** The built-in profile assumed 200k for every `claude-*`, so
  the engine trimmed Claude histories five times too early. Now 1M, 200k only for Claude 3,
  Opus / Sonnet 4.0, Opus 4.1 and the 4.5 models.

### Security

- **Dependencies with known advisories updated:** `hono` 4.13, `@hono/node-server` 1.19.17,
  `undici` 7.30.1, `fast-uri` 3.1.9 (transitive). `npm audit` reports none.
- **Zod 4.** Zod 3 accumulates an issue for every failing array element without a cap
  (GHSA-mrhx-c7xc-m3w5), so a large invalid body could exhaust memory before the request
  is refused. Error codes and paths in `400 bad_request` are unchanged; the human-readable
  part of the message now comes from Zod 4 (`Invalid input: expected string, received
  number` instead of `Expected string, received number`).

## v1.1.0 — 2026-10-27

Contract changes are additive: a request that does not use the new fields behaves exactly as
before.

### Added

- **Skills** ([RFC 0001](docs/rfcs/0001-skills-and-deferred-tools.md), SPEC §6.8). `skills[]` in
  the request, in the `SKILL.md` shape: `{ name, description, body, tools }`. The engine appends
  an index (name and description, sorted by name) to `system` and offers a built-in tool
  `load_skill`. It returns the skill's instructions and makes the skill's tools available from
  the next step.
- **Deferred tools.** `tools[].defer_loading: true` keeps a tool out of the model's context
  until a skill or a search activates it. A call to a tool that is not loaded yet gets
  `tool_not_loaded`: it is not executed, does not count toward `max_tool_calls` and is not
  treated as a repeat.
- **`search_tools`.** A built-in tool offered when a deferred tool belongs to no skill. It runs
  BM25 over tool names, descriptions and argument names, works the same on every provider and
  is reproducible from the request. Matches activate from the next step; matches that belong to
  a skill point the model to `load_skill`.
- **The prompt cache survives activation.** On Anthropic models with tool search, activated
  tools arrive as `tool_reference` blocks inside the conversation, so the cached prefix never
  changes. On other providers the next step's tools array grows: one prefix cache miss per
  activation.
- **Still stateless.** What is loaded is derived from the history on every run, from `tool`
  messages the engine marks `builtin: true` (harness obligation H20). Trimming never drops a
  turn that carries an activation in effect.
- Built-in calls appear in `tool_calls[]` with `builtin: true`. New journal events:
  `skill_loaded`, `skill_unknown`, `skills_restored`, `tool_search`,
  `builtin_history_invalid`.
- [`examples/sqlite-harness`](examples/sqlite-harness): a complete harness on SQLite with no
  dependencies, end to end, with a chat in the terminal (`npm run example:sqlite`).

### Changed

- **Vercel AI SDK 6** (`ai` 6.0, `@ai-sdk/anthropic` 3.0, `@ai-sdk/openai-compatible` 2.0).
  Usage is read from the SDK's unified split of uncached, cache read and cache write tokens;
  billing still records the uncached input (SPEC §8.1). On `tool_choice: none` steps Anthropic
  now keeps the tools array and receives `tool_choice: { type: "none" }`.
- README: a banner, badges, a comparison with neighbouring tools, and a quickstart with the
  published image.

## v1.0.1 — 2026-10-15

- **Fix: the quickstart works.** `npm run dev` and `npm start` read `.env`. Before,
  `cp .env.example .env` followed by `npm run dev` failed with `ENGINE_TOKEN is required`.
  Node 22.9+ is required.
- **Docs: the trust model.** README states what "a prompt-injected model can ask, not act"
  depends on, and what the engine guarantees itself.
- **Docs: `AGENTS.md`**, one instruction file for any coding agent.
- **Images.** Every `vX.Y.Z` tag publishes `ghcr.io/paveler/theloop` after typecheck and tests.

No contract changes.

## v1.0.0 — 2026-10-15

First public release: the agent loop as a stateless HTTP service.

- **Contract:** [SPEC.md](SPEC.md), `contract_version: "1"`. One `POST /runs` is one run, with
  everything in the request. SSE with replay, synchronous cancel, at-least-once callback with
  `GET /runs/{id}` recovery, and a session lock held until `ack`.
- **Loop:** driven step by step; tools run only after `finish-step`; limits at the step
  boundary; detectors for repeated calls and empty results; a format gate for fenced blocks
  with repair steps.
- **Write intents:** a tool with `effect: write` must answer `deferred`; approvals live in the
  harness.
- **Usage:** one record per provider attempt (`ok | failed | unknown`), cache tokens, optional
  cost, estimated budgets.
- **Providers:** Anthropic, OpenAI, DeepSeek, GLM, GigaChat, MiniMax and any OpenAI-compatible
  endpoint, with a per-key queue and AIMD.
- **Operations:** controlled egress, provider proxies, graceful shutdown, an error webhook, an
  in-memory event journal, engine text in `en` / `ru`.
