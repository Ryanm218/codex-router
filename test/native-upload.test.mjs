import assert from "node:assert/strict";
import http from "node:http";
import { installStableFetchTransport } from "../src/fetch-transport.mjs";
import test from "node:test";
import { createNativeUpload, uploadMbps } from "../src/native-upload.mjs";

test("pacing requires explicit decimal Mbps, with canonical zero overriding legacy", () => {
  for (const value of [undefined, "", "0", "-1", "0.99", "20.01", "NaN", "Infinity", "1e2", "0x10"]) {
    assert.equal(uploadMbps({ CODEX_ROUTER_UPLOAD_MBPS: value }), 0);
  }
  for (const rate of [1, 20]) assert.equal(uploadMbps({ MODEL_ROUTER_UPLOAD_MBPS: String(rate) }), rate);
  assert.equal(uploadMbps({ MODEL_ROUTER_UPLOAD_MBPS: "0", CODEX_ROUTER_UPLOAD_MBPS: "10" }), 0);
  assert.equal(uploadMbps({ MODEL_ROUTER_UPLOAD_MBPS: " 2.5 " }), 2.5);
  assert.equal(uploadMbps({ CODEX_ROUTER_UPLOAD_MBPS: "10" }), 10);
});

test("disabled and small uploads keep original fetch parameters", async () => {
  for (const [rate, size] of [[0, 20000], [10, 16384]]) {
    const upload = createNativeUpload(rate);
    const init = { method: "POST", body: Buffer.alloc(size) };
    assert.equal(upload.large(size), false);
    assert.equal(await upload.fetch("unused", init, (_, sent) => sent), init);
  }
});

function simulated(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  // Exactly 8 ms per 8192 bytes.
  const upload = createNativeUpload(8.192, () => now);
  const events = [];
  function send(label, signal, pause) {
    const body = Buffer.alloc(3 * 8192, label);
    return upload.fetch("unused", { method: "POST", body, signal }, async (_, init) => {
      assert.equal(init.duplex, "half");
      assert.equal(new Headers(init.headers).get("content-length"), String(body.length));
      const chunks = [];
      for await (const chunk of init.body) {
        events.push([label, now]);
        chunks.push(chunk);
        if (chunks.length === 1) await pause;
      }
      assert.deepEqual(Buffer.concat(chunks), body);
    });
  }
  async function tick(ms) {
    now += ms;
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { events, send, tick };
}

test("concurrent uploads share a FIFO with no catch-up after late timers", async t => {
  const { events, send, tick } = simulated(t);
  const pair = Promise.all([send("a"), send("b")]);
  await tick(0);
  await tick(80);
  assert.deepEqual(events, [["a", 0], ["b", 80]]);
  for (let i = 0; i < 4; ++i) await tick(8);
  await pair;
  assert.deepEqual(events.slice(2), [["a", 88], ["b", 96], ["a", 104], ["b", 112]]);
});

test("backpressure reserves no future slots and an aborted waiter leaves the queue", async t => {
  const { events, send, tick } = simulated(t);
  const { promise, resolve } = Promise.withResolvers();
  const slow = send("a", undefined, promise);
  const controller = new AbortController();
  const canceled = assert.rejects(send("b", controller.signal), { name: "AbortError" });
  const fast = send("c");
  await tick(0);
  controller.abort();
  await canceled;
  for (let i = 0; i < 3; ++i) await tick(8);
  await fast;
  await tick(500);
  resolve();
  await tick(0);
  await tick(8);
  await slow;
  assert.deepEqual(events, [["a", 0], ["c", 8], ["c", 16], ["c", 24], ["a", 524], ["a", 532]]);
});

test("paced attempts never mutate reusable headers or data and a fresh length follows each body", async () => {
  const headers = Object.freeze({ "Content-Type": "application/json" });
  const upload = createNativeUpload(20);
  for (const body of ["📷".repeat(9000), Buffer.alloc(20000)]) {
    await upload.fetch("unused", { method: "POST", headers, body }, async (_, init) => {
      assert.equal(new Headers(init.headers).get("content-length"), String(Buffer.byteLength(body)));
      const chunks = [];
      for await (const chunk of init.body) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), Buffer.from(body));
    });
  }
});

test("native fetch relays early rejection and redirects without replay, survives mid-body reset", async t => {
  const dispatcher = installStableFetchTransport({ environment: {} });
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    req.once("data", () => {
      if (req.url === "/reset") return req.socket.destroy();
      res.writeHead(Number(req.url.slice(1)), { Location: "/unexpected", Connection: "close" });
      res.end("early response");
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await dispatcher.destroy();
  });
  const upload = createNativeUpload(2);
  const send = path => upload.fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
    method: "POST", body: Buffer.alloc(250000), signal: AbortSignal.timeout(5000),
  });
  for (const code of [401, 413, 421]) {
    const response = await send(code);
    assert.equal(response.status, code);
    assert.equal(await response.text(), "early response");
  }
  await assert.rejects(send("307"), { code: "upstream_redirect_refused" });
  await assert.rejects(send("reset"), /fetch failed/);
  assert.deepEqual(hits, ["/401", "/413", "/421", "/307", "/reset"]);
});

test("a rejected transport releases its waiter and preserves error identity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const upload = createNativeUpload(1, () => 0);
  const failure = Object.assign(new Error("reset"), { code: "ECONNRESET" });
  let waiting;
  const init = { method: "POST", body: Buffer.alloc(30000) };
  await assert.rejects(upload.fetch("unused", init, async (_, { body }) => {
    await body.next();
    waiting = assert.rejects(body.next(), error => error === failure);
    await new Promise(resolve => setImmediate(resolve));
    throw failure;
  }), error => error === failure);
  await waiting;
});
