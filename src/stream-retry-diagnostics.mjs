// Metadata only. Advice on the wire is not a measurement of the client's backoff.
const classes = new Set([
  "server_error", "rate_limit_exceeded", "overloaded_error", "invalid_request_error",
  "authentication_error", "insufficient_quota", "local_router_error",
  "local_router_stream_failed", "local_router_protocol_error", "ERR_RESPONSES_WS_INVALID_SSE",
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT",
]);

function classify(value) {
  if (value === undefined) return "missing";
  if (typeof value !== "string") return "non_string";
  return value.length <= 64 && classes.has(value) ? value : "other";
}

export function retryAdvice(headers, now) {
  if (headers === undefined) return { form: "missing" };
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return { form: "unsupported" };
  let count = 0;
  let value;
  for (const name in headers) {
    if (++count > 128) return { form: "overflow" };
    if (name.length !== 11 || !/^retry-after$/i.test(name) || !Object.hasOwn(headers, name)) continue;
    if (value !== undefined) return { form: "ambiguous" };
    value = headers[name];
  }
  if (value === undefined) return { form: "missing" };
  if (Array.isArray(value)) return { form: "ambiguous" };
  if (Number.isInteger(value) && value >= 0 && value <= 9999999999) {
    return { form: "number", ms: value * 1000 };
  }
  if (typeof value !== "string" || value.length > 64) return { form: "unsupported" };
  const text = value.replace(/^[ \t]+|[ \t]+$/g, "");
  if (/^\d{1,10}$/.test(text)) return { form: "seconds", ms: Number(text) * 1000 };
  if (/^\d+\s*,/.test(text)) return { form: "ambiguous" };
  const match = text.length === 29 && /^[A-Z][a-z]{2}, (\d\d) ([A-Z][a-z]{2}) (\d{4}) (\d\d):(\d\d):(\d\d) GMT$/.exec(text);
  if (match) {
    const [, day, month, year, hour, minute, second] = match;
    const index = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ").indexOf(month);
    const deadline = Date.UTC(+year, index, +day, +hour, +minute, +second);
    if (new Date(deadline).toUTCString() === text) {
      return { form: "date", ms: Math.max(0, deadline - now), past: deadline < now };
    }
  }
  return { form: "unsupported" };
}

export function logRetryDiagnostic(record) {
  console.error("[codex-router] ws_error_attempt " + JSON.stringify(record));
}

// The sink is synchronous. A diagnostics failure must never trigger a second error frame.
export function recordErrorAttempt(sink, event, source, reason) {
  try {
    const now = Date.now();
    const error = event.error ?? event.response?.error;
    const terminal = source === "sse_failure_terminal";
    const local = source === "local_rejection" || source === "stream_failure";
    const status = event.status;
    sink({
      at: new Date(now).toISOString(), source,
      status: !terminal && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      origin: terminal ? null : reason ? "synthetic_502" : local ? "local" : "supplied",
      reason,
      errorType: classify(error?.type), errorCode: classify(error?.code), eventCode: classify(event.code),
      errorHeaders: retryAdvice(error?.headers, now), eventHeaders: retryAdvice(event.headers, now),
    });
  } catch {
    // Best effort only.
  }
}
