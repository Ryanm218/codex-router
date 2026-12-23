import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { observeClaudeUploads } from "../src/claude-upload.mjs";

const route = { provider: "custom", slug: "custom/claude-test" };

test("reset during upload never reports a completed write or sensitive metadata", async (t) => {
  const server = http.createServer((req) => req.once("data", () => req.socket.destroy()));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const samples = [];
  const send = observeClaudeUploads((_, url, init) => fetch(url, init), false, (s) => samples.push(s));
  const url = `http://127.0.0.1:${server.address().port}/sensitive-path`;
  await assert.rejects(send(route, url, { method: "POST", body: Buffer.alloc(8 * 1024 * 1024) }));
  assert.equal(samples.length, 1);
  assert.equal(samples[0].writeMs, null);
  assert.equal(samples[0].headersMs, null);
  assert.equal(samples[0].status, null);
  assert.doesNotMatch(JSON.stringify(samples), /sensitive|fetch failed|127\.0/);
});

test("untimed dispatches stay unknown and logger failures cannot retry a request", async () => {
  const samples = [];
  let calls = 0;
  const send = observeClaudeUploads(async () => { calls++; return { status: 503 }; }, true, (s) => {
    samples.push(s);
    throw new Error("unavailable");
  });
  const init = { method: "POST", body: "π" };
  for (const target of [null, { slug: "custom/other" }, route, route]) {
    assert.equal((await send(target, "https://example.test", init)).status, 503);
  }
  assert.equal(calls, 4);
  assert.deepEqual(samples.map((s) => s.dispatch), [3, 4]);
  assert.deepEqual(samples.map((s) => s.claudeAttempt), [1, 2]);
  assert.ok(samples.every((s) => s.bytes === 2 && s.writeMs === null && s.loopback === false));
});

test("early headers freeze an incomplete observation even when bodySent follows", async () => {
  const { channel } = await import("node:diagnostics_channel");
  const request = { method: "POST" };
  const samples = [];
  const send = observeClaudeUploads(async () => {
    channel("undici:request:create").publish({ request });
    channel("undici:client:sendHeaders").publish({ request, socket: { destroyed: false } });
    return { status: 413 };
  }, false, (s) => samples.push(s));
  await send(route, "http://localhost", { method: "POST", body: "example" });
  channel("undici:request:bodySent").publish({ request });
  assert.equal(samples.length, 1);
  assert.equal(samples[0].status, 413);
  assert.equal(samples[0].writeMs, null);
  assert.equal(samples[0].localWriteMbps, null);
});
