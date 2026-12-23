import { subscribe } from "node:diagnostics_channel";

// Only request creation is synchronous with fetch. Later events belong to
// the Undici request object, even when sockets are reused across callers.
let binding;
const pending = new WeakMap();
function listen(channel, observe) {
  subscribe(channel, (event) => {
    try { observe(event); } catch { /* A diagnostics subscriber must never throw. */ }
  });
}
listen("undici:request:create", ({ request }) => {
  if (!binding || request.method !== "POST") return;
  pending.set(request, binding);
  binding.request = request;
  binding = undefined;
});
listen("undici:client:sendHeaders", ({ request, socket }) => {
  const state = pending.get(request);
  if (!state) return;
  state.socket = socket;
  state.start = performance.now();
  state.writeMs = null;
});
listen("undici:request:bodySent", ({ request }) => {
  const state = pending.get(request);
  if (state?.socket && !state.socket.destroyed && !request.aborted) {
    state.writeMs = performance.now() - state.start;
  }
});

function emit(sample) {
  console.error("[codex-router] claude_upload " + JSON.stringify(sample));
}

export function isRoutedClaude(route) {
  return route?.provider === "custom" && route.slug?.startsWith("custom/claude-");
}

export function observeClaudeUploads(fetchRoute, claudeSurface, log = emit) {
  let dispatch = 0;
  let claudeAttempt = 0;
  return (route, url, init) => {
    const ordinal = ++dispatch;
    if (!isRoutedClaude(route)) {
      return fetchRoute(route, url, init);
    }
    return measure(route, url, init, ordinal, ++claudeAttempt);
  };

  async function measure(route, url, init, ordinal, attempt) {
    const state = { writeMs: null };
    const start = performance.now();
    let response;
    try {
      const previous = binding;
      let result;
      try {
        binding = state;
        result = fetchRoute(route, url, init);
      } finally {
        binding = previous;
      }
      response = await result;
      return response;
    } finally {
      pending.delete(state.request);
      state.socket = state.request = undefined;
      try {
        const headersMs = response ? performance.now() - start : null;
        const bytes = Buffer.byteLength(init.body);
        const writeMs = response ? state.writeMs : null;
        log({
          at: new Date().toISOString(),
          surface: claudeSurface ? "claude" : "responses",
          loopback: ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname),
          dispatch: ordinal, claudeAttempt: attempt, bytes, writeMs, headersMs,
          localWriteMbps: writeMs > 0 ? bytes * 0.008 / writeMs : null,
          status: response?.status ?? null, error: !response,
        });
      } catch { /* Never change delivery or retry on telemetry failure. */ }
    }
  }
}
