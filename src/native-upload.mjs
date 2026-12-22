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
export function createNativeUpload(rate, now = () => performance.now()) {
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
    due = time + next.bytes / (rate * 125);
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

  async function* slices(body, signal) {
    for (let i = 0; i < body.length; i += CHUNK) {
      const chunk = body.subarray(i, i + CHUNK);
      await wait(chunk.length, signal);
      signal.throwIfAborted();
      yield chunk;
    }
  }

  const large = size => rate > 0 && size > BYPASS;
  async function send(url, init, fetchImpl = globalThis.fetch) {
    if (!rate || !large(Buffer.byteLength(init.body))) return fetchImpl(url, init);
    const bytes = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body);
    const headers = new Headers(init.headers);
    headers.set("content-length", String(bytes.length));
    const failed = new AbortController();
    const signal = init.signal ? AbortSignal.any([init.signal, failed.signal]) : failed.signal;
    try {
      // A streamed POST cannot be replayed automatically at a redirect target.
      const response = await fetchImpl(url, {
        ...init, headers, body: slices(bytes, signal), duplex: "half", redirect: "manual",
      });
      return await rejectGenerationRedirect(response);
    } catch (error) {
      // A socket failure need not abort the caller. Release its pending slot
      // without masking the original error used by the delivery classifier.
      failed.abort(error);
      throw error;
    }
  }
  return { large, fetch: send };
}
