# RFC 0005: Gemini Interactions and Claude Messages extensions

| | |
|---|---|
| Status | Implemented for v1.8.0 |
| Contract | Additive to `contract_version: "1"` |
| Touches | SPEC §4.2, §4.11, §5.1–§5.3, §6, §7–§11, and §12.4 |
| Release order | Gemini model transport, Claude Messages extensions, then hosted tools in verified combinations |

## 1. Scope

Add Gemini as a named provider through the Google AI Studio Interactions API. Support ordinary
streamed responses, functions, signed thought replay, native audio and video, and opt-in
background execution. Extend the existing Anthropic Messages path with opt-in advisory task
budgets and Message Threads. Add selected tools that the providers execute, under explicit
limits and separate accounting.

One `POST /runs` still has one in-memory run, one logical result and the existing callback,
session lock and acknowledgement. The harness owns canonical history. The engine executes
declared HTTP tools only after a provider step reaches an actionable boundary, and write
tools still register a deferred intent. Neither provider receives HTTP tool URLs, credentials
or harness approval duties. Keep the existing OpenAI Responses and Chat Completions paths.

| Need | Gemini | Claude |
|---|---|---|
| Keep reasoning through tool results | Signed `thought` steps or provider-held interaction state | Existing signed thinking blocks, optionally stored in a Message Thread |
| Run a model response in the background | Background Interactions on supported models | Messages SSE and `pause_turn` continuations |
| Pace work across a tool-use turn | Thinking controls and engine limits | Token-denominated Anthropic Task Budget plus engine limits |
| Analyze media natively | Audio and video through Google Files | Existing image input. Audio and video require an external tool that supplies text or frames. |
| Delegate a durable agent session | Gemini Managed Agents or Deep Research through a harness-owned connector | Claude Managed Agents through a harness-owned connector |

Gemini background mode schedules a provider response. It has no Astra-style deadline that
automatically carries the goal across tool calls. Claude Message Threads are a short-lived
cache of conversational state. Managed Agents, persistent sandboxes, and complete hosted
agent sessions have their own ownership and cancellation model. The adapter work below
covers direct model calls.

## 2. Additive request and result fields

| Field | Default and validation |
|---|---|
| `llm.provider: "gemini"` | Selects Google AI Studio Interactions. Accepts the request key or `GEMINI_API_KEY` / `GEMINI_API_KEY_FILE`. Vertex AI IAM is outside this provider. |
| `llm.gemini_interactions` | Optional strict object for Gemini only. `background` defaults to false. `state` is `"client"` by default, or `"provider"`. Background implies provider state. An explicit `state: "client"` with background is HTTP 400. |
| `llm.gemini_interactions.thinking_level` | `low`, `medium`, `high`, or `xhigh`, selected from the documented release profiles. Reject simultaneous `llm.params.thinking` for Gemini. Optional `thinking_summary: true` requests a summary on models that support it. |
| `llm.anthropic_messages` | Optional strict object for `provider: "anthropic"`. `thread: true` authorizes provider-held Message Threads. `task_budget_tokens` sets an advisory total, an integer from 20,000 through the engine total-token ceiling. Neither is enabled by default. |
| `llm.{gemini_interactions,anthropic_messages}.json_schema` | Optional `{ name, schema }` for provider-native structured output on a supported model. Compile locally on receipt. Reject `output_checks` in the same run and combinations the provider does not support. |
| `llm.{gemini_interactions,anthropic_messages}.hosted_tools` | Optional allowlist in §6 of this RFC. Ordinary HTTP tools stay in `tools[]`. |
| `assistant.provider_replay` | Optional opaque string, 256 KiB maximum. The harness persists it with the assistant message and echoes it unchanged. Keep existing `openai_replay` intact. |
| `result.provider_output` | Optional typed projection for sources and `structured_output: true` on a completed, schema-valid model answer. The engine emits no provider artifact in the run-token projection or default SSE. |
| `usage.calls[].provider_usage` | Optional provider-specific counters, including separately billed tool usage and cache detail where reported. Existing common token fields stay authoritative. |

The first release accepts a single model candidate for provider state, media, native
structured output, task budgets or hosted tools. Plain client-state Gemini can join an ordered
fallback chain. Reject unsupported combinations at admission with a field path. Use documented
model capabilities keyed by exact IDs and known snapshots, not a prefix guess for beta
features. Optional modes require a verified endpoint and model combination. Unknown Gemini
models may use the baseline foreground text and function path after provider validation.

`provider_output` is scoped to the winning provider and has shape
`{ provider, sources?, structured_output? }`. Each source is an HTTP(S) URL citation
`{ type: "url", url, title? }` or a provider file citation
`{ type: "file", file_id, title? }`. The first release returns citations without offsets.
Sources are capped at 100 per run. Google Search suggestions use a bounded authenticated
result field. Render provider attribution under Google's terms and isolate the provider HTML.
`provider_usage` is a discriminated record keyed by provider with documented numeric
counters, rather than a copy of the vendor payload. For native structured output, validate
the final text with the compiled schema before setting the success flag. A provider refusal
or a complete but invalid JSON result fails with a localized provider error and retains
reported usage. Length truncation follows the existing length outcome. The engine's
fallback answer never carries `structured_output: true`.

Gemini uses native JSON schemas and rejects `output_checks` in this release. Gemini media uses a tagged source and preserves the existing OpenAI form.

```json
{
  "llm": {
    "provider": "gemini",
    "model": "gemini-4-hydrogen",
    "gemini_interactions": { "background": true }
  },
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "Summarize the recording and identify key timestamps." },
        { "type": "video", "source": { "provider": "gemini", "file_id": "example-video" } }
      ]
    }
  ],
  "limits": { "timeout_ms": 1800000 },
  "wait": false,
  "callback": { "url": "https://example.net/run-results" }
}
```

The example omits the request API key, system prompt and contract version. Gemini media
requires the caller's project key in `llm.api_key`. The client uploads the file and keeps it
available across replay. The adapter verifies its ready state, media type and provider resource
name using the same project credential, then builds an `audio` or `video` input from the
verified metadata. Accept a resource ID only, and validate the metadata URI against the
provider Files URI format before sending it back to Google. The engine fetches no arbitrary
media URL, inline upload, or YouTube link through this feature. Media remains limited to
initial run history in the first version. Images use the existing controlled image resolver.
[Gemini audio](https://aistudio.google.com/docs/audio) · [Gemini video](https://aistudio.google.com/docs/video-understanding)

## 3. Gemini model transport

Start with `/v1beta/interactions` and `Api-Revision: 2026-05-20`, as documented for
the ordered steps format. Pin the path and revision together and validate them against
fixtures. Use controlled egress with the registered Google origin and adapter-owned
`x-goog-api-key` and revision headers. Per-request base URLs remain exclusive to the existing
compatible gateway path. Map thinking controls to `generation_config.thinking_level`
and `generation_config.thinking_summaries: "auto"`. The summary stream follows
`stream.expose_reasoning`; the signed thought step is retained for replay even when Google
supplies no summary.
[Gemini thinking](https://aistudio.google.com/docs/thinking)

Map engine system, user content, assistant content and approved function definitions to
Interactions input. Correlate a `function_result` with the exact `call_id` and name. Assemble
the entire batch first, validate the ID, name and arguments, and pass it to the existing
runner. Only an authoritative provider checkpoint can produce executable calls. Treat an
advertised but unsupported action, duplicate ID or incomplete argument as a protocol error or
the existing synthetic tool error as appropriate. Never treat a server-tool step as a harness
function. Preserve ordered model output, thought and function steps for stateless replay.
[Interactions](https://aistudio.google.com/docs/interactions-overview) · [Function calling](https://aistudio.google.com/docs/function-calling) · [Thought signatures](https://aistudio.google.com/docs/thought-signatures)

Client state uses `store: false`. Provider state uses `store: true` and
`previous_interaction_id` with only the appended tail. Every child resends the system instruction, current tool
declarations, generation configuration and response format. The engine retains the full effective
history for local checks and can establish a new foreground chain with full replay when a
prior interaction is definitely unavailable and no accepted action is outstanding. Expiry is
different from ambiguous acceptance. Accepted jobs and their calls never fall back to another
candidate. Do not retry a create that might have been accepted without an ID.

Background create returns an interaction ID. Poll with bounded abortable backoff. Keep the
same ID on network failure, 429 or 5xx. A terminal completed result emits text once. An
actionable client-function checkpoint dispatches through the normal tool loop and continues by
creating a child interaction with the function results. With revision `2026-05-20`, only
`interaction.completed` with `requires_action` and fully closed, supported function steps
can dispatch calls. The final SSE event supplies usage and status, and the preceding events
supply the ordered steps. Polling requires a complete `requires_action` snapshot. Reject
calls on a plain `completed` response. Unknown statuses or action shapes fail closed. No client tool
runs after a failed, cancelled or incomplete result. A pending action abandoned by a step
limit, run termination or deferred write is cancelled where the provider allows it. A later
run with the harness-owned result continues from authenticated stateless replay only if the
verified wire supports replay of that checkpoint. Otherwise reject write tools in that mode
at admission before they can register an intent.

Use the current run clock and provider slot. Keep 120 s as the default. A single Gemini
background candidate may request an engine timeout of up to 24 h with `wait: false` and a
callback above 10 min. The provider may stop sooner. Cancel a known active interaction on
engine cancel, timeout or shutdown with a bounded independent `POST /interactions/{id}/cancel`. A failed cancellation
reports unknown usage where needed. A dropped client SSE connection leaves the run active.
Expose existing SSE deltas while foreground streaming. Background progress is polling-only
in the first version and publishes response text at the terminal or actionable checkpoint.
[Background and cancellation](https://aistudio.google.com/docs/background-execution)

## 4. Claude Messages

Keep the existing Anthropic adapter for ordinary Messages. Reuse its signed reasoning
round-trip, model-aware parameter mapping and cache breakpoints. Add adapter-owned request
options or an explicit one-step transport at the same boundary when the SDK cannot represent
a required wire feature. The runner continues to drive the loop. Never enable the SDK's
automatic thread replay or function execution.

**Task budgets.** Map `task_budget_tokens` to `output_config.task_budget` and send the pinned
`task-budgets-2026-03-13` beta header on verified models. Start the budget for a new user turn.
For a continuation that resends the full history, preserve the original total and let Claude
account for what it has seen. Never decrement it by the engine's full re-sent input usage.
Same-turn replay after history rewriting requires a trustworthy persisted remainder. If no
remainder is available, omit the advisory budget on the rebased request and keep the engine
limits. The initial budget mode refuses write tools at admission. If a read endpoint
returns `deferred` during that mode, pair its call with a synthetic protocol error and
continue the same turn under the run's limits. Release a cross-run budget later only
with authenticated carry-over.
Task budget and Message Threads may be selected separately. Enable their combination only
on documented and verified models with stable continuation accounting.
[Anthropic Task Budgets](https://platform.claude.com/docs/en/build-with-claude/task-budgets)

**Message Threads.** Send the pinned `message-threads-2026-08-12` header and
`thread: { type: "create" }` with the effective full prompt. Continue using the prior
`message_stop` response ID, send only the new messages and omit `system` and `tools` as
required by the wire. The logical prompt and pinned provider fields must match. An explicit `thread_not_found` rejection
establishes expiry. The expired thread can be recreated once for that step from full local history if that history is
valid for the requested mode and no content or unaccounted work was accepted on this attempt.
Treat ambiguous errors as unknown and preserve the engine's no-retry-after-content rule.
A prefix edit, changed tools, skill activation or final-answer mode that changes fixed fields
uses a new thread before the next request. The client can save authenticated continuity
metadata between runs, but a thread may expire within minutes.
[Anthropic Message Threads](https://platform.claude.com/docs/en/build-with-claude/message-threads)

**Server continuations.** A verified `pause_turn` appends the exact assistant blocks and
uses a new budget-checked provider attempt. No external tool executes on a pure pause.
Charge each continue against the existing step and run caps. Keep pending native tool state
and tool declarations coherent. If a continuation needs a tool forbidden by the final-step
policy, decline it and take the existing limit or fallback answer path. Drain the inbox only
at a boundary where it is legal to append a user message. The first rollout keeps
Messages-hosted tools and threads mutually exclusive until tests verify their composition
with fixed tool declarations, repairs and limits. Also reject mixed Claude-hosted and
HTTP tools in the first release. Omit inbox user messages while resuming a native pause.
[Anthropic server tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools)

## 5. Replay, accounting, and egress

- Sign new replay envelopes with a dedicated purpose under the operator's engine key. Bind
  them to version, provider, wire dialect, exact model, effective origin, a keyed credential
  scope, mapped assistant content and a digest of the complete effective prefix, including
  system and tool definitions. The assistant projection excludes engine annotations such
  as `operation_id`. An unsealed or oversized same-turn checkpoint cannot dispatch a tool
  that depends on its later replay. A stored provider ID is usable only with a matching envelope
  or a handle returned earlier in the current run. Never trust raw IDs in `meta` or request
  options. Expired, edited, foreign and over-limit envelopes cannot authorize a continuation.
- Retain the expected order of signed thoughts or native blocks. Clean canonical replay may
  start a fresh turn where the wire supports it. A same-turn continuation that requires
  missing signed state fails closed before dispatching tools. Do not export raw native
  outputs in logs, SSE or the run-token view. Return typed citation metadata and safe
  provider-side output references through the authenticated result only. Apply the existing
  redaction and result-retention limits.
- Each provider create or Messages POST is one billing attempt. Lookups, polling,
  reconnect and cancellation are sub-operations. Record provider terminal usage once,
  including on a processed refusal. Count cached input separately without subtracting it
  twice. Claude input already excludes cache reads and writes. Gemini uses the pinned
  Interactions usage definition. Preserve its separate thinking or tool counters when
  supplied and include them in billed totals only where the provider defines them as
  separately billable. For Gemini, add thought tokens to output and internal tool prompt
  tokens to input when the wire total confirms they are separate. A provider ID and missing final usage produce one conservative
  unknown attempt, including the reserved output budget.
- Check time, token and cost budgets against effective full context even when a provider
  receives just a delta. Use documented bounded media accounting. If duration and media
  charges cannot be priced before a request, reserve the model's maximum applicable
  input and reject `max_cost` for that combination. A provider task budget or hosted-tool
  grant does not replace engine preflight or hard budgets.
- Route provider requests, media metadata, polls, cancellations and any downloads through
  controlled egress. Caller project credentials are mandatory for file IDs, vector stores
  or other provider resources. Allow only the registered provider origin and its dedicated
  authentication headers. Provider-hosted searches and sandboxes are explicit opt-ins.
  Their network activity occurs under provider policy. Use harness HTTP tools when the
  operator needs its own network restrictions or approval rules.
- Record new loop decisions as named log events in SPEC §12.4 and localize new failed-run
  and model-facing text in both existing locales. Logs carry operation classes and outcomes,
  without replay blobs, credentials or resource IDs.

## 6. Hosted tools and session-based agents

Start with `google_search` and `code_execution` for Gemini, and `web_search`, `web_fetch`
and `code_execution` for Claude. Claude uses basic `web_search_20250305` and
`web_fetch_20250910`, without implicit code execution for filtering. Files or sandboxes that outlive one provider turn require a
separate resource-ownership design. Each adapter owns its tool names and versions. All
provider-hosted execution stays outside the HTTP tool invariant. Reject unsupported native
tool combinations rather than silently dropping one of the declarations.

When a specific tool has an enforceable provider count, send the remaining limit and debit
reported calls. When a provider exposes no hard limit on internal calls, use a separately
named `max_hosted_steps` from 1 to 8, counting any provider attempt that offered a hosted
tool, including ambiguous submissions. This limits how many attempts can offer the tool.
The provider can still make several internal calls in one attempt. Require that budget
whenever native tools are enabled. Disallow hosted tools in repairs, the text-only final
step, and any final step where existing §10.1 would prohibit execution. Reject `max_cost` and a request token price list with hosted tools until separate charges
can be reported without misrepresenting the price as the full cost. Return sources with
their original meaning, including provider attribution where required by verified fixtures.
[Google Search grounding](https://aistudio.google.com/docs/google-search) · [Claude server tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools)

Claude Managed Agents and Gemini Deep Research or Managed Agents should first be callable
from a harness-owned HTTP tool using existing `accepted` or `deferred` semantics. The
connector creates the provider session or job, owns credentials and retention, follows
events, and handles interruption. A change to theloop's kernel for direct session
management needs a separate RFC with explicit ownership and billing semantics across
pause, resume and restart. This RFC includes no public session registry.
[Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) · [Gemini Deep Research](https://aistudio.google.com/docs/deep-research)

## 7. Implementation and acceptance

1. **Gemini.** Add named-provider setup, foreground Interaction streaming, full replay
   for text and function calls, and model profiles. Add tagged media and background
   execution after their wire and usage fixtures pass. Verify the supported media and
   action states with opt-in provider smoke only when authorized.
2. **Claude.** Add advisory budgets, then opt-in Message Threads. Cover expiry and rebasing
   independently. Enable supported strict output with local validation.
3. **Hosted tools.** Add the first provider-specific tool lists, output attribution, and
   the budget and pause rules above. Publish a checked model and combination matrix in SPEC.
4. **Contract gate.** Update `SPEC.md` and schemas in the implementation PRs. Keep examples,
   existing providers, the run-token projection, and the callback contract working.
   Run typecheck, unit/integration tests and build. No live credentials in CI.

The wire fixtures must cover ordinary streams, replay on a later run, tampered or foreign
envelopes, cached/thinking usage, refused or partial output, expired threads, multi-call
batches, a Gemini function checkpoint, an ambiguous background create with no second POST,
reconnect on the same ID, malformed terminal output, cancellation during polling and tools,
inbox order, media credential scope, and paid-tool admission on the last allowed step.
