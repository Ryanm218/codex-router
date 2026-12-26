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
    const logs = [];
    const upload = createNativeUpload(rate, undefined, sample => logs.push(sample));
    const init = { method: "POST", body: Buffer.alloc(size) };
    assert.equal(upload.large(size), false);
    assert.equal(await upload.fetch("unused", init, (_, sent) => sent), init);
    assert.equal(await upload.fetchClaude("unused", init, (_, sent) => sent), init);
    assert.deepEqual(logs, []);
  }
});

function simulated(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  // Exactly 8 ms per 8192 bytes.
  const logs = [];
  const upload = createNativeUpload(8.192, () => now, sample => logs.push(sample));
  const events = [];
  function send(label, signal, pause, transport = upload.fetch) {
    const body = Buffer.alloc(3 * 8192, label);
    return transport("unused", { method: "POST", body, signal }, async (_, init) => {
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
  return { events, send, tick, logs, upload };
}

test("concurrent uploads share a FIFO with no catch-up after late timers", async t => {
  const { events, send, tick, logs } = simulated(t);
  const pair = Promise.all([send("a"), send("b")]);
  await tick(0);
  await tick(80);
  assert.deepEqual(events, [["a", 0], ["b", 80]]);
  for (let i = 0; i < 4; ++i) await tick(8);
  await pair;
  assert.deepEqual(logs.map(s => [s.initial_wait_ms, s.span_ms, s.mbps]), [[0, 104, 1.26], [80, 32, 4.096]]);
  assert.deepEqual(events.slice(2), [["a", 88], ["b", 96], ["a", 104], ["b", 112]]);
});

test("backpressure reserves no future slots and an aborted waiter leaves the queue", async t => {
  const { events, send, tick, logs } = simulated(t);
  const { promise, resolve } = Promise.withResolvers();
  const slow = send("a", undefined, promise);
  const controller = new AbortController();
  const canceled = assert.rejects(send("b", controller.signal), { name: "AbortError" });
  const fast = send("c");
  await tick(0);
  controller.abort();
  await canceled;
  assert.deepEqual(logs[0], {
    state: "partial", bytes: 0, limit_mbps: 8.192, initial_wait_ms: null, span_ms: null, mbps: null,
  });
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

test("a short tail counts only bytes following the first release, without response latency", async () => {
  let now = 0;
  const logs = [];
  const upload = createNativeUpload(8.192, () => now, sample => logs.push(sample));
  await upload.fetch("private", { body: Buffer.alloc(20480) }, async (_, { body }) => {
    now = 50;
    for await (const chunk of body) now += 8;
    now += 1000;
  });
  assert.deepEqual(logs, [{
    state: "complete", bytes: 20480, limit_mbps: 8.192, initial_wait_ms: 0, span_ms: 16, mbps: 6.144,
  }]);
});

test("early response freezes a single partial record even when pulls continue", async () => {
  const logs = [];
  const upload = createNativeUpload(20, undefined, sample => logs.push(sample));
  let stream;
  await upload.fetch("unused", { body: Buffer.alloc(20000) }, async (_, { body }) => {
    stream = body;
    await stream.next();
    return new Response(null, { status: 413 });
  });
  while (!(await stream.next()).done) { /* simulate late transport pulls */ }
  assert.equal(logs.length, 1);
  assert.equal(logs[0].state, "partial");
  assert.equal(logs[0].bytes, 8192);
  assert.equal(logs[0].mbps, null);
});

test("throwing telemetry preserves success and the original transport failure", async () => {
  let calls = 0;
  const upload = createNativeUpload(20, undefined, () => { calls++; throw new Error("log"); });
  const init = { body: Buffer.alloc(20000) };
  const ok = new Response();
  assert.equal(await upload.fetch("unused", init, async (_, { body }) => {
    for await (const chunk of body) assert.ok(chunk.length);
    return ok;
  }), ok);
  const failure = new Error("original");
  await assert.rejects(upload.fetch("unused", init, async () => { throw failure; }), err => err === failure);
  assert.equal(calls, 2);
});

test("native and routed Claude uploads take turns on the same budget", async t => {
  const { events, send, tick, logs, upload } = simulated(t);
  const pair = Promise.all([send("n"), send("c", undefined, undefined, upload.fetchClaude)]);
  await tick(0);
  for (let i = 0; i < 5; ++i) await tick(8);
  await pair;
  assert.deepEqual(events, [["n", 0], ["c", 8], ["n", 16], ["c", 24], ["n", 32], ["c", 40]]);
  assert.equal("route" in logs[0], false);
  assert.equal(logs[1].route, "claude");
  assert.deepEqual(logs.map(s => s.mbps), [4.096, 4.096]);
});

for (const strict of [false, true]) test(`mixed loopback uploads share 10 Mbps and preserve both bodies (strict=${strict})`, async t => {
  const dispatcher = installStableFetchTransport({ environment: {} });
  t.after(() => dispatcher.destroy());
  const received = new Map();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.set(req.url, Buffer.concat(chunks));
    res.end("ok");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const upload = createNativeUpload(10, undefined, undefined, { strict });
  const size = 524288;
  const start = performance.now();
  await Promise.all([upload.fetch, upload.fetchClaude].map(async (send, i) => {
    const body = Buffer.alloc(size, i);
    const response = await send(`http://127.0.0.1:${server.address().port}/${i}`, {
      method: "POST", body, signal: AbortSignal.timeout(10000),
    });
    assert.equal(await response.text(), "ok");
    assert.deepEqual(received.get("/" + i), body);
  }));
  const elapsed = performance.now() - start;
  t.diagnostic(`aggregate ${2 * size / (125 * elapsed)} Mbps in ${elapsed} ms`);
  assert.ok(elapsed >= (2 * size - 8192) / 1250 - 20);
});

test("strict uploads charge tiny bodies, split grants and discard idle credit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const logs = [];
  const upload = createNativeUpload(8.192, () => now, value => logs.push(value), { strict: true });
  assert.equal(upload.large(0), false);
  assert.equal(upload.large(1), true);
  const events = [];
  const send = (fn, size) => fn("unused", { body: Buffer.alloc(size) }, async (_, init) => {
    const chunks = [];
    for await (const chunk of init.body) {
      events.push([now, chunk.length]);
      chunks.push(chunk);
    }
    assert.equal(Buffer.concat(chunks).length, size);
  });
  const both = Promise.all([send(upload.fetch, 8192), send(upload.fetchClaude, 128)]);
  for (const ms of [0, 40, 1]) {
    now += ms;
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  await both;
  assert.deepEqual(events, [[0, 4096], [40, 128], [41, 4096]]);
  assert.equal(logs[0].route, "claude");
  assert.equal(logs[0].mbps, null);
  assert.equal(logs[1].mbps, 0.799);
  assert.equal(createNativeUpload(0, undefined, undefined, { strict: true }).large(1), false);
});

test("only the waiting head recovers bounded jitter, stalls reset the schedule", async t => {
  const { events, send, tick } = simulated(t);
  const pair = Promise.all([send("a"), send("b"), send("c")]);
  for (const ms of [0, 10, 6, 16, 7, 1, 15, 6, 8, 8]) await tick(ms);
  await pair;
  assert.deepEqual(events.map(e => e[1]), [0, 10, 16, 32, 40, 55, 61, 69, 77]);
});

test("cancelled head cannot donate timer credit to the next waiter", async t => {
  const { events, send, tick } = simulated(t);
  const cancel = new AbortController();
  const a = send("a");
  const rejected = assert.rejects(send("b", cancel.signal));
  const c = send("c");
  await tick(0);
  cancel.abort();
  await rejected;
  for (const ms of [10, 6, 2, 8, 8, 8]) await tick(ms);
  await Promise.all([a,c]);
  assert.deepEqual(events.map(e => e[1]), [0,10,18,26,34,42]);
});

test("strict direct pull after a late timer starts a fresh slot", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const pacer = createNativeUpload(8.192, () => now, undefined, {strict:true});
  const times = [];
  const sending = pacer.fetch("unused", {body: Buffer.alloc(4*4096)}, async (_, {body}) => {
    for await (const chunk of body) {
      times.push(now);
      if (times.length === 2) now = 9;
    }
  });
  for (const delta of [0, 6, 3, 1]) {
    now += delta;
    t.mock.timers.tick(delta);
    await new Promise(resolve => setImmediate(resolve));
  }
  await sending;
  assert.deepEqual(times, [0,6,9,13]);
});

for (const strict of [false, true]) {
  test("absolute and rolling grant bounds under jitter, strict=" + strict, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let clock = 0;
    let seed = 27;
    for (const rate of [20, 7.25, 1]) {
      const upload = createNativeUpload(rate, () => clock, undefined, { strict });
      const max = strict ? 4096 : 8192;
      const bytes = rate * 125;
      const events = [];
      const send = async (_, {body}) => {
        for await (const part of body) events.push([clock,part.length]);
      };
      const size = max * 32 + 71;
      const both = Promise.all([upload.fetch("a", {body:Buffer.alloc(size)}, send),
        upload.fetchClaude("b", {body:Buffer.alloc(size)}, send)]);
      for (let i=0; events.length<66 && i<300; i++) {
        seed = (seed*16807)%2147483647;
        const step = i===0 ? 0 : Math.max(1, Math.floor(max/bytes) + seed%6 - 2);
        clock += step;
        t.mock.timers.tick(step);
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(events.length,66);
      await both;
      for (let i=0; i<events.length; i++) {
        let total=0;
        for (let j=i; j<events.length; j++) {
          total+=events[j][1];
          const extra = i ? Math.min(max, 2*bytes) : 0;
          assert.ok(total <= (events[j][0]-events[i][0])*bytes + max + extra + 1e-6);
        }
      }
    }
  });
}
