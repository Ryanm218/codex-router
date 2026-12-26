import { rejectGenerationRedirect } from "./generation-redirect.mjs";

const CHUNK = 8192;
const STRICT_CHUNK = 4096;
const BYPASS = 16 * 1024;

export function uploadMbps(env = process.env) {
  const raw = String(env.MODEL_ROUTER_UPLOAD_MBPS ?? env.CODEX_ROUTER_UPLOAD_MBPS ?? "").trim();
  const rate = Number(raw);
  return /^\d+(?:\.\d+)?$/.test(raw) && rate >= 1 && rate <= 20 ? rate : 0;
}

// One FIFO charges even the last slice. Only an actively waiting head can
// recover bounded timer jitter. Idle time and stalled pulls earn no credit.
export function createNativeUpload(rate, now = () => performance.now(), observe, { strict = false } = {}) {
  const chunkSize = strict ? STRICT_CHUNK : CHUNK;
  const queue = new Set();
  let due = 0;
  let timer;
  let previousSlot = 0;
  function pump(armed) {
    timer = undefined;
    if (!queue.size) return;
    const time = now();
    const next = queue.values().next().value;
    if (due > time) {
      // Round down and recheck on early wake, never spin or release early.
      timer = setTimeout(() => pump(armed ?? next), Math.max(1, Math.floor(due - time)));
      return;
    }
    queue.delete(next);
    const slot = next.bytes / (rate * 125);
    const late = time - due;
    const credit = armed === next && late < previousSlot && late < slot
      ? Math.min(late, 2) : 0;
    const deadline = Math.max(due, time - credit) + slot;
    due = deadline > time ? deadline : time + slot;
    previousSlot = slot;
    next.grant();
    if (queue.size) pump();
  }

  function wait(bytes, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const entry = {
        bytes,
        grant() {
          signal.removeEventListener("abort", cancel);
          resolve();
        },
      };
      function cancel() {
        queue.delete(entry);
        if (!queue.size) {
          clearTimeout(timer);
          timer = undefined;
        }
        reject(signal.reason);
      }
      signal.addEventListener("abort", cancel, { once: true });
      queue.add(entry);
      if (timer === undefined) pump();
    });
  }

  async function* slices(body, signal, progress) {
    if (progress) progress.pull = now();
    for (let i = 0; i < body.length; i += chunkSize) {
      const chunk = body.subarray(i, i + chunkSize);
      await wait(chunk.length, signal);
      signal.throwIfAborted();
      if (progress && !progress.logged) {
        progress.last = now();
        progress.first ??= progress.last;
        progress.firstBytes ??= chunk.length;
        progress.bytes += chunk.length;
        // A transport need not pull again after the last chunk.
        if (progress.bytes === body.length) report(progress, "complete");
      }
      yield chunk;
    }
  }

  function report(progress, state) {
    if (!progress || progress.logged) return;
    progress.logged = true;
    const { first, last, pull, bytes } = progress;
    // Only count bytes released AFTER the first grant over this interval.
    const span = last - first;
    const mbps = span > 0 ? (bytes - progress.firstBytes) / (125 * span) : NaN;
    const rounded = value => Number.isFinite(value) ? Number(value.toFixed(3)) : null;
    try {
      observe({
        ...(progress.claude ? { route: "claude" } : {}),
        state, bytes, limit_mbps: rate,
        initial_wait_ms: rounded(first - pull),
        span_ms: rounded(span),
        mbps: rounded(mbps),
      });
    } catch {
      // Diagnostics must never replace a transport result or error.
    }
  }

  const large = size => rate > 0 && size > (strict ? 0 : BYPASS);
  async function send(url, init, fetchImpl = globalThis.fetch, claude = false) {
    if (!rate || !large(Buffer.byteLength(init.body))) return fetchImpl(url, init);
    const bytes = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body);
    const headers = new Headers(init.headers);
    headers.set("content-length", String(bytes.length));
    const progress = observe && { bytes: 0, logged: false, claude };
    const failed = new AbortController();
    const signal = init.signal ? AbortSignal.any([init.signal, failed.signal]) : failed.signal;
    try {
      // A streamed POST cannot be replayed automatically at a redirect target.
      const response = await fetchImpl(url, {
        ...init, headers, body: slices(bytes, signal, progress), duplex: "half", redirect: "manual",
      });
      return await rejectGenerationRedirect(response);
    } catch (error) {
      // A socket failure need not abort the caller. Release its pending slot
      // without masking the original error used by the delivery classifier.
      failed.abort(error);
      throw error;
    } finally {
      report(progress, "partial");
    }
  }
  return {
    large,
    fetch: (url, init, fetchImpl) => send(url, init, fetchImpl),
    fetchClaude: (url, init, fetchImpl) => send(url, init, fetchImpl, true),
  };
}
