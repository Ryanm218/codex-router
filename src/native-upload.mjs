import { rejectGenerationRedirect } from "./generation-redirect.mjs";

const CHUNK = 8192;
const BYPASS = 16 * 1024;

export function uploadMbps(env = process.env) {
  const raw = String(env.MODEL_ROUTER_UPLOAD_MBPS ?? env.CODEX_ROUTER_UPLOAD_MBPS ?? "").trim();
  const rate = Number(raw);
  return /^\d+(?:\.\d+)?$/.test(raw) && rate >= 1 && rate <= 20 ? rate : 0;
}

// One queue per router process. Charge even the last slice, and never bank
// unused time. Each generator waits only when pulled by the HTTP transport.
export function createNativeUpload(rate, now = () => performance.now(), observe, budget) {
  const queue = new Set();
  let due = 0;
  let timer;
  function pump() {
    timer = undefined;
    if (!queue.size) return;
    const time = now();
    if (due > time) {
      timer = setTimeout(pump, Math.ceil(due - time));
      return;
    }
    const next = queue.values().next().value;
    queue.delete(next);
    const limit = budget ? Math.min(rate, budget()) : rate;
    if (budget && next.progress) {
      next.progress.min = Math.min(next.progress.min ?? rate, limit);
      next.progress.lastLimit = limit;
    }
    due = time + next.bytes / (limit * 125);
    next.grant();
    if (queue.size) pump();
  }

  function wait(bytes, signal, progress) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const entry = {
        bytes, progress,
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
    for (let i = 0; i < body.length; i += CHUNK) {
      const chunk = body.subarray(i, i + CHUNK);
      await wait(chunk.length, signal, progress);
      signal.throwIfAborted();
      if (progress && !progress.logged) {
        progress.last = now();
        progress.first ??= progress.last;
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
    const mbps = span > 0 ? (bytes - CHUNK) / (125 * span) : NaN;
    const rounded = value => Number.isFinite(value) ? Number(value.toFixed(3)) : null;
    try {
      observe({
        ...(progress.claude ? { route: "claude" } : {}),
        state, bytes, limit_mbps: rate,
        ...(budget ? { adaptive_min_mbps: progress.min ?? null, adaptive_last_mbps: progress.lastLimit ?? null } : {}),
        initial_wait_ms: rounded(first - pull),
        span_ms: rounded(span),
        mbps: rounded(mbps),
      });
    } catch {
      // Diagnostics must never replace a transport result or error.
    }
  }

  const large = size => rate > 0 && size > BYPASS;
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
