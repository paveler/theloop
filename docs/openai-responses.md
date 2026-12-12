# OpenAI Responses integration

Engine release target is 1.7.0. The additions retain contract version `"1"`.
This design covers the three GPT-6.3 Astra launch capabilities and the Responses API features that fit the engine's tool and billing contracts.

## Request contract

Use `llm.provider: "openai"` and opt in with `llm.openai_responses: {}`. Existing OpenAI requests select Chat Completions. Other providers reject this field. Select any OpenAI Responses model ID the API accepts; capability checks for the Astra features use the documented model IDs.

| Field in `llm.openai_responses` | Wire behavior |
| --- | --- |
| `persistent: true` | GPT-6.3 Astra. Sets `reasoning.experimental.persistent.deadline: "24h"`, adds the hosted `clock` tool, enables background mode, and omits fixed effort. |
| `reasoning_mode` | `standard` or `pro` on supporting models. GPT-6.3 Astra supports Standard mode. |
| `reasoning_effort` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Reject simultaneous `llm.params.thinking`; otherwise the existing medium/high budget mapping applies if given. Reject both settings for persistent mode. |
| `reasoning_summary` | `auto`, `concise`, or `detailed`. Send as `reasoning.summary`; expose summary deltas only under the existing reasoning-stream flag. |
| `background: true` | Use a resumable provider job. Require the engine's asynchronous submission with a callback when the requested run timeout exceeds the existing ceiling. |
| `completion_window` | `soonest`, `2h`, or `8h` for background jobs. Discounted windows require the default tier. |
| `service_tier` | `auto`, `default`, `flex`, `priority`, `fast`, or `ultrafast` on supporting models. Pass the selected tier to OpenAI. |
| `verbosity` | `low`, `medium`, or `high` in `text.verbosity`. |
| `json_schema` | An object with `name` and `schema`; send a strict `text.format`. The client parses JSON when a completed result has `openai.structured_output: true`. Reject `output_checks` in structured mode. Provider refusals and incomplete output have separate semantics. |
| `cache_ttl` | `30m` or `12h` in `prompt_cache_options.ttl` on supporting models. Send reusable instructions as the first developer input. |
| `compact_threshold` | Optional automatic provider compaction threshold from 1,000 to 900,000 tokens. |
| `hosted_tools` | Optional bounded list of allowlisted native tools. Requires a single candidate and a separate `max_hosted_tool_calls` budget (1–64). Accept web search, file search on explicit vector-store IDs, image generation, and code interpreter in an OpenAI-managed sandbox. One entry per type. |

User content adds `{ "type": "audio", "file_id": "file-…" }` and `{ "type": "video", "file_id": "file-…" }` for capable Responses candidates. Map them to `input_audio` and `input_video_reference` with `execution: "server"` for video. Add one server `video_read` tool when video is present. The caller uploads the files to the same OpenAI project ahead of the run and manages their lifetime. Media and file search require an explicit request key. Media is admitted only on Astra and reserves a full model input allowance per attempt when its billable size cannot be known. The engine's existing fetched-image path remains in use for images.

Validate typed options and incompatible combinations on receipt. Require a single Responses candidate for persistent mode and for media until fallback has an explicit representation for capability differences. Reject stop and seed on Responses. For Astra use a 1,050,000-token context profile, a 922,000 maximum input, and a 128,000 per-attempt output ceiling. Retain the normal total-token budget and allow the caller to raise it within the existing contract. Never assume a model ID grants access or that a user-supplied key belongs to a particular OpenAI project.

## One provider attempt

Use a native Responses adapter implementing the engine's AI SDK language-model interface or the equivalent one-step boundary. There is one provider creation per recorded attempt, with SDK retries disabled. The same egress client, configured OpenAI origin, key selection, queue, retry policy, localizations and redaction rules apply. Send normal runs with `store: false`; request encrypted reasoning for lossless stateless tool continuations. Background mode deliberately permits provider retention. Scope provider IDs to the current run and use fixed-path controlled HTTP for retrieval and cancellation. The engine keeps its existing SSE and callback transport.

Convert the existing model prompt into ordered developer, user, assistant, function call and function-result items. Functions set `strict: false`; Astra accepts fixed `low` through `max`. Reject an explicit output limit below 16. Preserve provider call IDs across HTTP tool execution and deferred continuation. For non-background continuation resend the prefix and replay complete typed items in order. Preserve assistant phase, encrypted reasoning, and Responses-native tool and timing items. Keep replay material out of SSE and logs. The assistant message can carry a bounded `openai_replay` envelope authenticated by the engine and bound to the effective prefix, visible assistant content, origin, model and provider credential. A later run may replay complete envelopes from the same engine and provider scope. On a mismatch rebuild from canonical messages for ordinary mode and fail a persistent continuation if its active prefix was changed. Incomplete/canceled output, output-gate repair drafts and conversations whose prefix was changed must not be replayed as complete Responses items.

The request declares sorted function definitions. Only fully assembled function calls from a successful terminal response enter the engine tool loop. Model input never selects an endpoint or creates an approved mutation. Keep the existing validation, tool limits, synthetic pairing, cancellation, deferred write handling, and repair rules. Map response text and reasoning summary deltas, completion, refusal, and limits explicitly. Preserve text on interruption. Refusal fails the run with a localized response and preserves provider usage when reported. Map `max_output_tokens` to the existing length outcome and a persistent deadline expiry to a localized terminal timeout retaining any text. Unknown terminal states fail closed.

## Persistent and background lifecycle

A single background candidate can opt into a run timeout up to 86,400,000 ms and uses the existing 120,000 ms default unless the caller raises it. Long runs consume the same in-process admission and provider concurrency as other runs. A process restart still loses its in-memory run. Initial background creation returns a response ID. Poll with bounded, abortable waits and capped backoff. Retrieval failures after the ID is known stay on the same ID. Background mode uses polling and emits terminal text once. Foreground Responses streams deltas. If the create request may have been accepted but its ID is unavailable, record unknown usage and finish without sending a duplicate POST.

Within the run, continue with the latest completed response ID and the new function-call outputs. Keep the original deadline settings and the clock declaration on each continuation. Send an inbox message at the existing step boundary. Track the absolute provider cutoff when available. Start no new attempt after the cutoff, and never send a configuration update that extends the authorized run. A final answer closes the persistent turn; inbox messages queued at that point remain in `pending_messages`. A normal Responses run after a deferred HTTP tool result can replay its original function call. Persistent runs reject write tools and output checks at admission so a run never has to transfer its active deadline after a deferred call or repair. Async cancellation, shutdown and local timeout issue best-effort cancellation with an independent short deadline. Account for terminal usage if available, otherwise mark the one create attempt unknown. Never cancel a provider job on SSE disconnect alone.

## Native tools, context, and billing

Use the provider's `max_tool_calls` for the separate hosted budget and debit observed hosted calls. A lost attempt with paid tools reserves its whole grant. Clock and video are model infrastructure and excluded from the engine's HTTP function budget. Disable externally acting tools on the final text-only step using `tool_choice: "none"`, preserving required declarations. The hosted clock and video reader are infrastructure for their respective modes. Keep proprietary output items and data out of default SSE. Expose useful URL citations and generated asset references through typed result metadata, with the same content redaction as assistant text. Never follow URLs or download generated files on the caller's behalf. Remote MCP, shell, apply-patch and computer-use actions go through harness-owned HTTP tool definitions with the existing write-intent contract. OpenAI-hosted alternatives that bypass those controls are outside this integration. Realtime, voice generation, fine-tuning, and batch processing are distinct API surfaces.

Account one usage record for every creation attempt. The Responses transport maps full input, cache read and cache-write tier breakdown, output and reasoning tokens to the usage contract; subtract cache tokens from uncached input exactly once. Keep the priced unit convention for user-provided rates. GPT-6.3 Astra automatically changes rates above 272,000 input tokens, and service tier can affect rates. Apply the caller's conservative rates and label Responses cost as estimated. Preserve both cache-write TTL buckets and the actual service tier per attempt. Paid hosted tools and server media can incur separate charges or unavailable preflight estimates. Reject `limits.max_cost` for combinations that cannot be conservatively estimated with the request's billing inputs. Document model-token cost, provider add-on charges, and estimates separately. Do not retry after the first content event or after accepting a background job.

## Verification and release

- Mock the wire through the real engine and controlled local egress. Assert developer and media inputs, native tool allowlist, strict output format, IDs, empty/failed/incomplete/refusal outcomes, input accounting including cache and reasoning, and compatibility with ordinary OpenAI and other providers.
- Test persistent continuation with clock and unchanged deadline, poll retry without duplicate creation, provider and local timeout, cancellation/shutdown, local step and billing limits, ignored late results, and tools disabled at the final text boundary.
- Test replay across tool steps and a later normal run, and from a history with a changed prefix. Exercise redaction, unknown items, no secrets and no unapproved media fetch. Verify the default path against existing regression tests.
- Run typecheck, unit/integration tests and build. Land through a green PR. Tag the merged commit, verify GitHub release artifacts and image, and publish the site changelog using its featured release treatment.

## References

- [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
- [Create a model response](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [Persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning)
- [Background mode](https://developers.openai.com/api/docs/guides/background)
- [Audio understanding](https://developers.openai.com/api/docs/guides/audio-understanding)
- [Video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding)
- [Using tools](https://developers.openai.com/api/docs/guides/tools)
- [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
