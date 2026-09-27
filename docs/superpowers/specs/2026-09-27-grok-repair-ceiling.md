# Grok repair ceiling — design

Date: 2026-09-27. Base: local `main` `96811541`. Follows `2026-09-22-grok-repair-progress-idle.md`, which this design amends.

## Goal

A Grok OAuth progress-only repair that keeps producing parsed progress but never reaches a terminal ends at a bounded wall-clock ceiling or when its withheld output grows past a bounded size. It then takes the same terminal path as a repair idle. A repair that completes inside both bounds is unchanged.

## What is failing

The 2026-09-22 design made withheld progress reset the 120s repair idle ("stays open until `response.completed`") and bridge the router's 10-minute stall with U+2060 keepalives every 30s. Neither bound caps a repair whose upstream never finishes. So the only terminal is xAI closing the socket.

Evidence from 2026-09-27 (`~/.codex/codex-router/router.log`, `usage-events.jsonl`):

- 76 `grok-oauth/grok-4.7` requests since 2026-09-26 12:24Z: 70×200, 4×502, 2×status 0. p50 6.0s. p95 3558s.
- 502s at 06:33, 07:32, 08:31 and 10:21Z, each `upstream-phase-failed=true phase=repair … repair_first_event_ms≈8400 repair_total_ms≈3540900 error=TypeError`, then `SocketError (UND_ERR_SOCKET)`. The 09:22Z request returned 200 after 3006s with `outputTokens: 69`, `reasoningStreamed: false` and `firstTokenMs: 3006484`.
- `repair-idle=true` count in the log: 0.
- All of them belong to one Codex Desktop session (`rollout-2026-09-27T05-27-23-01a0e11e…`). It went quiet at 05:33:47Z, and Codex retries the same turn after each 502.
- Live sample at about 10:30Z, during the hang that started 10:21:30Z: forwarder↔xAI socket `bytes_in` grew about 730 KB per 30s, which is about 24 KB/s. The LiteLLM→forwarder client socket grew about 220 B per 30s, which is one keepalive chunk. So upstream is streaming progress that is withheld (content or tool-call deltas, not forwarded reasoning), and each withheld event resets the idle and triggers a keepalive. The router stall resets on every byte after release (`empty-completion-guard.mjs:518`).
- No `max_output_tokens` is set anywhere in the Grok OAuth path.

The withheld content itself was not captured, so "degenerate runaway generation" is an inference from the byte rates and the missing terminal.

## Constraints

- Keep every 2026-09-22 behavior inside the bounds: progress-only idle reset, the U+2060 bridge, withholding until `response.completed`, the comment and sliced-lifecycle rules.
- Do not change `GROK_STREAM_STALL_MS`, the transport or gateway bounds, the primary attempt, or `EmptyCompletionGuard`.
- On a ceiling, use the same terminal as a repair idle. Strict after-tool repair writes one Chat Completions error frame with a new code and no `[DONE]`. Optional repair keeps attempt 1. A client abort stays `AbortError`.
- Never forward withheld content on a ceiling. It is uncertified.
- No live xAI call. No LiteLLM edit.

## Alternatives

- **Only set `max_output_tokens` on the repair.** It is unverified whether `cli-chat-proxy` / xAI honors it, and verifying that needs a live call. Rejected as the fix; noted as future work.
- **Detect degenerate repetition in the withheld text.** Heuristic, with false-positive risk on legitimate repetitive tool arguments. Rejected.
- **Stop sending keepalives after N minutes and let the router stall fire.** The stall aborts the socket (`AbortError`), which drops the buffered state and mislabels the failure. The 2026-09-22 design rejected exactly this. Rejected.
- **Revert `96811541`.** That brings back the 10-minute stall aborts on legitimate slow repairs. Rejected.

## Architecture

Two new env-tunable bounds, read in `src/grok-stream-timeouts.mjs` next to `grokRepairIdleMs`, using the same parsing rules (unset means default, `0` disables, invalid means default):

- `CODEX_ROUTER_GROK_REPAIR_MAX_MS` is a **new absolute limit on the repair body read**, measured from the start of the repair `consumeResponsesStream`. The default equals the resolved `grokStreamStallMs()` (10 minutes). The old stall only limited *silent intervals*, so a repair that forwarded reasoning could run longer than 10 minutes before. After this change it cannot, unless the env raises the limit.
- `CODEX_ROUTER_GROK_REPAIR_MAX_BYTES` caps the total raw bytes read from the repair body. It counts every chunk as it is received, before parsing, so it covers unfinished frames, snapshot payloads (`.done`, `output_item.*`, terminal `output`) and forwarded reasoning alike, with nothing counted twice. The default is 64 MiB. This is a secondary bound for when `MAX_MS` is disabled or raised, not the primary fix. At the observed runaway rate of about 24 KB/s it fires after about 45 minutes, so the time limit normally fires first. The default is a policy choice; the observed wire rate does not validate it as a size for legitimate output.

`consumeResponsesStream` gains `maxMs` and `maxBytes` options, used only by the repair call site. The primary attempt passes neither.

- **Clock.** Deadlines use `performance.now()` (monotonic), not `Date.now()`. The existing idle deadline moves to the same clock.
- **Per-read wait.** `wait = min` over the *enabled* deadlines only: idle remaining when `idleMs > 0`, and ceiling remaining when `maxMs > 0`. When neither is enabled, the read is a plain `reader.read()`, unchanged. `readUpstreamChunk(reader, wait, makeError)` rejects with `makeError()` **before** calling `reader.cancel()`, and never awaits the cancel. The caller passes the error factory for whichever enabled deadline is earlier. On a tie, the ceiling error is used.
- **Pre-read check.** Before each read, if the enabled ceiling has passed, the stream throws `GrokRepairCeilingError` (`code: "grok_repair_ceiling"`, `reason: "time"`) and fires `reader.cancel()` without awaiting it. The idle pre-read check keeps its current place. Because this check runs every loop iteration, the ceiling holds even when reads are always ready and never time out.
- **Byte check.** After each chunk is received, and before its blocks are dispatched, its byte length is added to a counter. If the counter exceeds the enabled `maxBytes`, the stream throws `GrokRepairCeilingError` with `reason: "bytes"` (cancel fired, not awaited). The counter runs before parsing, so a chunk that crosses the cap is never partially dispatched.
- **Terminal precedence.** A terminal event parsed from a chunk that is under both caps returns normally. The time check only runs before the *next* read, so a terminal that arrives in time is honored. A chunk that crosses the byte cap is rejected whole, even if it contains a terminal. That is acceptable at 64 MiB.

At the repair call site (`grok-oauth-forwarder.mjs` about line 948), the catch is rewritten so abort wins explicitly. The ordering lives in an exported pure function, `classifyRepairReadError(error, signal)`, which returns `"abort" | "idle" | "ceiling" | "other"`. The catch dispatches on its result:

1. If `controller.signal.aborted` is true, treat the failure as a client abort, whatever the error is. Log it as today (`logUpstreamPhaseFailure("repair", …)`) and rethrow an `AbortError` (`controller.signal.reason` when it is an `AbortError`, otherwise `new DOMException("aborted", "AbortError")`). A ceiling or idle error is never written to a client that already left.
2. Otherwise a `GrokRepairIdleError` takes today's idle path.
3. Otherwise a `GrokRepairCeilingError` logs one line: `[grok-oauth] repair-ceiling=true reason=<time|bytes> model=… max_ms=… max_bytes=… repair_bytes=<n> <timing>`. It logs no text. Strict repair sets `repairFailure = { code: "grok_repair_ceiling", message: "Grok's repair kept generating without finishing, so the router ended it at the repair ceiling." }`, and the existing `progress-only-unrepairable` path writes one error frame with no `[DONE]`. Optional repair keeps attempt 1, the same as `repairIdle`.
4. Anything else is logged and rethrown, unchanged.

`isRepairProgressEvent`, `repairChunkResetsIdle` and the U+2060 bridge are unchanged. The bridge resets the router's downstream stall, but it cannot extend the new absolute deadline.

## Failure modes

- **A legitimate repair longer than 10 minutes gets cut.** This is a deliberate new absolute limit. Before, a repair that kept forwarding reasoning had no limit. Raise it with the env, or set `0` to disable.
- **A legitimate repair body larger than 64 MiB gets cut.** Implausible for a single turn. The env raises it.
- **Codex retries the turn after the error frame.** Codex retries about five times on its own (AGENTS.md "Upstream retries"). Each retry is now bounded at about 10 minutes instead of about 59, but the loop itself is out of scope. The log line makes it visible.
- **Idle and ceiling timers race.** Only enabled deadlines join the minimum. The earlier one wins, and a tie goes to the ceiling.
- **Client abort coincides with a bound.** The signal check comes first, so the result is always `AbortError`, with no frame written.
- **`reader.cancel()` hangs.** It is never awaited on these paths, and the rejection is settled before cancel is called.
- **Wall-clock jumps (NTP, sleep).** The monotonic clock is used.

## Verification

Test-first. These are the new tests, red before implementation. Unit tests call `consumeResponsesStream` or `readUpstreamChunk` directly. If they are not exported yet, export them under a test-only name, as the existing helpers are. Forwarder tests use the existing fake-upstream harness. Every timing assertion uses a real timeout race (`Promise.race` with a timer), not a time check before an unbounded read.

Unit, deadline mechanics:

1. Idle first: idle 100ms, ceiling 1000ms, silent upstream. Rejects `GrokRepairIdleError` in less than 500ms.
2. Ceiling first: idle 1000ms, ceiling 100ms, silent upstream. Rejects `GrokRepairCeilingError` with `reason: "time"`.
3. Equal deadlines: both 100ms. Rejects `GrokRepairCeilingError`.
4. Continuously ready reads: progress chunks every 10ms, idle 200ms, ceiling 150ms. Rejects `GrokRepairCeilingError` with `reason: "time"` within 500ms.
5. Ceiling disabled (`maxMs: 0`): progress every 10ms for 400ms, then terminal. Returns normally after more than 300ms, which proves disabling works under load.
6. Idle disabled with ceiling enabled: silent upstream. Rejects on the ceiling.
7. Byte cap on an incomplete frame: one unfinished `function_call_arguments.delta` frame grows past `maxBytes: 1000` with no boundary. Rejects `reason: "bytes"`.
8. Byte cap on snapshot payloads: a `.done` or `output_item.done` whose payload exceeds the cap. Rejects `reason: "bytes"`.
9. Byte cap disabled (`maxBytes: 0`): more than 1000 bytes then terminal. Returns normally.
10. Terminal in time: a chunk containing a delta and `response.completed` just before the ceiling. Returns normally.
11a. Continuously ready reads without timers, in a child process: the scenario runs in a spawned `node` child (`spawnSync` with a `timeout` of 5s from the parent), because a microtask-only reader would starve any same-thread timer if the pre-read check were missing. The child builds a reader whose `read()` resolves immediately with a progress chunk forever, calls `consumeResponsesStream` with `maxBytes: 0`, idle disabled and ceiling 100ms, and exits 0 only on `GrokRepairCeilingError` with `reason: "time"`. The parent asserts exit code 0 and no timeout. A missing pre-read check shows up as a killed child, not a hung test run.
11. Cancel never resolves: a reader whose `cancel()` returns a never-settling promise. The ceiling rejection still arrives on time.

Forwarder, end to end:

12. Strict repair, ceiling 300ms, idle 200ms, withheld `output_text.delta` every 40ms, never completed. The client receives exactly one `grok_repair_ceiling` frame within 2s, no text deltas, no `[DONE]`, and the log has `repair-ceiling=true reason=time`.
13. The same with `function_call_arguments.delta`: no tool call is emitted.
14. Strict repair, byte cap 2000: the log has `reason=bytes`, and the client gets the same frame.
15. Optional repair hitting the ceiling keeps attempt 1's answer, with no error frame.
16. A repair that completes before both bounds releases its tool call unchanged.
17. A client abort during a withheld stream with the ceiling at 300ms: no `grok_repair_ceiling` frame is written and no `repair-ceiling` line is logged. The abort is logged as today.
17a. Abort and ceiling collision, via an explicit seam: the catch ordering lives in an exported pure function `classifyRepairReadError(error, signal)`, which returns `"abort" | "idle" | "ceiling" | "other"`, and the forwarder's catch dispatches on it. The unit test passes an already-aborted `AbortSignal` with a `GrokRepairCeilingError` and with a `GrokRepairIdleError`, and asserts `"abort"` both times. With a live signal it asserts `"ceiling"` / `"idle"` / `"other"`. The end-to-end test 17 keeps covering the HTTP abort path.
18. Env parsing in `grok-stream-timeouts.test.mjs`: default, `0`, invalid, and the default for `MAX_MS` following `CODEX_ROUTER_GROK_STREAM_STALL_MS`.

Run `node --test test/grok-repair-keepalive.test.mjs test/grok-repair-progress.test.mjs test/grok-oauth-forwarder.test.mjs test/grok-stream-timeouts.test.mjs test/responses-heartbeat.test.mjs test/empty-completion-router.test.mjs`. Existing tests stay green. No live xAI probe. After merge, restart the tray so the forwarder reloads, then confirm `repair-ceiling=true` or completed repairs in `router.log`.

Docs: add both env vars to `docs/TROUBLESHOOTING.md` beside `CODEX_ROUTER_GROK_REPAIR_IDLE_MS`, and add a CHANGELOG line.

## Review

- 2026-09-27 first cycle: `ASTRA_DESIGN: BLOCK — Withheld-output accounting has bypasses, and abort-race semantics and deadline verification need specification.` `ASTRA_ARCHITECTURE: BLOCK — The proposed delta-only cap does not bound incomplete frames or snapshot-derived withheld output.` Reviewer gpt-6-astra at medium reasoning.
- Revision: the parsed-delta cap is replaced by a raw repair-body byte cap counted before parsing. Explicit abort-first catch ordering; the rejection is settled before `cancel()`, which is never awaited. Monotonic clock, and only enabled deadlines join the minimum. Deterministic deadline tests use real timeout races.
- 2026-09-27: after the third block, Ryan explicitly authorized implementing test-first without a fourth design cycle (chat reply "2"). The Astra Medium final review still gates the commit.
- 2026-09-27 third cycle: `ASTRA_DESIGN: BLOCK — Test 11a's infinite immediately resolved reads starve the same-thread Promise.race timer when the pre-read check is missing … Test 17a also needs a specified injection seam.` Session `01a0e272-6cbb-7893-b1a4-ad1d771e0690`. Revision: 11a runs in a child process with a parent `spawnSync` timeout as the watchdog. 17a tests an exported `classifyRepairReadError(error, signal)` seam that the catch dispatches on.
- 2026-09-27 second cycle: `ASTRA_ARCHITECTURE: PASS`. `ASTRA_DESIGN: BLOCK — Continuously ready reads and the abort/ceiling collision lack deterministic verification.` Revision: added tests 11a (an immediately resolving reader proves the pre-read ceiling with no timer) and 17a (a forced abort and ceiling collision).
- 2026-09-27 final: `ASTRA_REVIEW: PASS`. Reviewer gpt-6-astra at medium reasoning, Codex session `01a0e283-7cfe-7731-bed9-3bf381197b30`. Evidence: the spec test set passed 164/164. Full `npm test` had the same failure set before and after (4 fail, 67 cancelled, all pre-existing and unrelated). Mutation checks: 11a fails without the pre-read ceiling check, and 17a fails without abort-first classification.
