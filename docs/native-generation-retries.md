# Native generation retries

The router defaults to `CODEX_ROUTER_NATIVE_RETRY_POLICY=at-most-once`.
Before automatically repeating a native generation POST, it requires both:

- No response bytes have reached the caller.
- A transport error positively identifies a failure before submission, such as
  DNS resolution, a refused connection or the dispatcher's connect timeout.

A connection reset, missing response headers or an edge 5xx can occur after
the origin executed the complete POST. The default policy relays these
uncertain failures instead of automatically submitting another generation.
Native generation redirects are refused; configure the final API endpoint.
The name describes this router's automatic replay policy for one request.
It does not prevent a client or another intermediary from independently retrying.

An operator may explicitly set `CODEX_ROUTER_NATIVE_RETRY_POLICY=availability`
to allow bounded retries of uncertain transport failures before client output.
This may repeat an already executed generation. Safe methods such as GET retain
bounded transport retries regardless of the generation policy. Every received
HTTP response, including 5xx and 429, is returned intact without automatic replay.
Image generation retains its separate zero-retry rule.

The existing limits remain:

- `CODEX_ROUTER_NATIVE_RETRIES`: at most two extra attempts by default; `0` disables retries.
- `CODEX_ROUTER_NATIVE_RETRY_BACKOFF_MS`: 250 ms initially, multiplied by three per retry.
- `CODEX_ROUTER_NATIVE_RETRY_BUDGET_MS`: the total retry allowance, derived from the bounded connect timeout by default.

Changing a limit never overrides delivery permission. The router rechecks
caller cancellation, relayed output and the total budget after asynchronous
backoff. A received response is never discarded to prepare an automatic retry. Attempt records contain only bounded
attempt numbers, delivery state, duration, status, approved error codes and
whether a retry was scheduled. They contain no input, response text, URL or credential.

Native HTTP bodies of 16 KiB or more can use Zstandard compression. The encoder
limits its history window to 512 KiB so a large frame does not require a 2 MiB
decoder window. This changes the transport encoding while preserving the exact
JSON, images, tool results and model selection. Repeated large images can use
more wire bytes with the smaller window. The routing regression verifies both
byte preservation and decoding with a 512 KiB window limit.

## Optional shared upload pacing

Set `MODEL_ROUTER_UPLOAD_MBPS=10` in the router process environment for a
10 Mbps decimal ceiling. Supply it again when rendering or reinstalling a
background service. Restart the router with the new environment to apply it.
Values from 1 through 20 may include decimals. An unset, invalid or zero value
disables pacing. The legacy `CODEX_ROUTER_UPLOAD_MBPS` is read only when the
primary variable is absent. To undo, remove both variables or set the primary
to zero, regenerate any installed service with that setting and restart.

Each process shares one FIFO across native turns, compaction, native vision,
agent payload relays, native image/search POSTs and routed Claude requests
(custom provider with a `custom/claude-*` slug). By default each attempt streams the
encoded bytes in slices of at most 8 KiB. Bodies of 16 KiB or less after
compression, replies and other routed providers bypass the limit. When pacing is
enabled, native WebSocket candidates over 16 KiB of plain JSON choose HTTP
before opening a socket. Compression can then make them small enough to bypass
pacing. Most long conversations may therefore use HTTP.

With a valid upload rate, set `MODEL_ROUTER_STRICT_UPLOAD=1` to share
the queue across every nonempty body on those paths. Strict mode limits
individual grants to 4 KiB and selects HTTP for native generation before
opening a WebSocket. Even small requests, including native image and search
POSTs, now wait in line, emit pacing metadata, refuse redirects and lose
transparent 421 replay. This can increase request latency. To restore legacy
behavior, unset the strict flag, regenerate the service and restart when idle.

This setting covers routed Claude generation through fetchForRoute. A local
gateway can buffer data and burst again upstream. Direct Codex and Claude
connections, other providers, non-native vision, search sidecars, embeddings
and decision calls are outside this queue. Download traffic is unchanged.

The queue limits request body bytes. An outstanding timer can recover up to
2 ms of scheduling delay, only below both adjacent slot lengths. A stall,
an idle pull or a change of waiting head gets no credit. From the first
grant, the byte allowance is the configured rate times elapsed time plus
one maximum grant. A rolling interval can also include the recovered delay.
At 20 Mbps, 50 ms allows up to 138,192 bytes by default or 133,192 in strict
mode. Per-attempt Mbps can exceed the setting on short spans, particularly
with just two slices. TCP and TLS overhead are additional. Timer delays can
still reduce throughput.
Socket buffering, TLS, retransmission, other processes and small requests can
still cause bursts. Pick a ceiling below the sustained upload capacity.
At 10 Mbps, 1.5 MB takes at least about 1.2 seconds by itself. At 3 Mbps
it takes about four seconds. Concurrent transfers share that capacity.
Pacing consumes existing timeouts, including the vision deadline and the
retry budget. Very slow transfers can cause a client to time out and resend.
Paced requests refuse redirects and do not transparently replay a 421.
Use the final upstream URL. The router's delivery policy still controls retries.

### Measuring paced uploads

Even in quiet mode, each paced HTTP attempt writes one `[codex-router] upload_pace`
JSON line to stderr. Retries have their own records. Bypassed requests have none.
`at` is UTC. `bytes` counts encoded body bytes handed to the transport.
`complete` means the last slice was offered, independent of HTTP success.
`partial` freezes the count when fetch settles early, even if later pulls occur.

`initial_wait_ms` measures first pull to first release. `span_ms` measures
first to last release. `mbps` is the decimal rate of bytes following the first
grant (up to 8 KiB by default or 4 KiB in strict mode) over that span, rounded to three decimals. No release gives null timings.
A missing or zero interval gives a null rate. A short final slice can depress
the result. Backpressure and concurrent requests reduce individual rates.
`limit_mbps` is shared per process. These measurements describe application
pacing and exclude server response time. Socket buffering, TLS and retransmits
make actual WAN throughput different.

## Routed Claude observations

The Responses handler logs one `[codex-router] claude_upload` JSON line per
`custom/claude-*` dispatch on the custom provider, including retries and
failover, even in quiet mode. Paced Claude dispatches also emit `upload_pace`
with `route` set to `claude`. Native records keep their existing format.
The shared queue affects `writeMs`, `headersMs` and `localWriteMbps`.
A gateway can buffer and resend at full speed, so combined WAN traffic can
exceed the router limit. Direct Claude sessions and separate vision bridge
calls bypass this observer.

- `at` records settlement in UTC. The `surface` hint is `claude` for the
  Anthropic adapter and `responses` otherwise (including Codex). Any caller
  can supply this hint. It has no authority and cannot identify a user.
- `dispatch` counts router fetch calls across destinations for this handler.
  `claudeAttempt` counts just the matching calls. Repeats can include
  rebuilds or failover. Retries inside downstream services are invisible.
- `bytes` measures the prepared body before gateway rewrites, even on error.
  `writeMs` spans Undici sending headers to local acceptance of the body.
  `localWriteMbps` uses that interval and can be extremely high for buffered
  writes. Missing or interrupted samples have null timing and rate. A zero
  interval gives a null rate. Neither field proves delivery or measures WAN
  throughput. `loopback` identifies a local gateway URL.
- `headersMs` measures dispatch to response headers, including generation
  when the gateway buffers a reply. `status` is the HTTP status. A rejected
  fetch (including a refused redirect) sets `error` true and leaves status
  and timings null. HTTP error responses still have a status.
