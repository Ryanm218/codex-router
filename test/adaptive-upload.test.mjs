import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validBudget, readBudget, adaptiveBudget } from "../src/adaptive-upload.mjs";
import { createNativeUpload } from "../src/native-upload.mjs";
import { responsesWsServiceEnvironment } from "../src/responses-ws-client.mjs";

const row = { v: 1, at: 100, expires: 135, cap: 20, source: "mini" };
test("bounded fresh data only and explicit service opt-in", async t => {
  assert.equal(validBudget(row, 134), true);
  for (const edit of [{at:111}, {expires:136}, {expires:110}, {cap:0}, {source:"claw"}, {v:2}]) {
    assert.equal(validBudget({...row, ...edit}, 110), false);
  }
  const env = { MODEL_ROUTER_UPLOAD_MBPS:"20", MODEL_ROUTER_ADAPTIVE_UPLOAD:"1" };
  assert.deepEqual(responsesWsServiceEnvironment(env), env);
  assert.deepEqual(responsesWsServiceEnvironment({...env, MODEL_ROUTER_UPLOAD_MBPS:"0"}), {});
  assert.equal(adaptiveBudget({}), undefined);
  const dir = await mkdtemp(join(tmpdir(), "wan-"));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const file = join(dir, "status");
  await writeFile(file, JSON.stringify(row), {mode:0o600});
  assert.deepEqual(await readBudget(file),row);
  await symlink(file, file+".link");
  await assert.rejects(readBudget(file+".link"));
  await writeFile(file,"x".repeat(2049));
  assert.equal(await readBudget(file),undefined);
});

test("shared FIFO falls to 3 on expiry mid-body, keeps ceiling and cancels queued request", async () => {
  const logs = [];
  let clock = 110;
  const q = createNativeUpload(20, undefined, x => logs.push(x), () => validBudget(row,clock) ? row.cap : 3);
  const body = Buffer.alloc(8192*8, 12);
  const abort = new AbortController();
  const transport = async (_, init) => {
    const parts = [];
    for await (const piece of init.body) {
      parts.push(piece);
      if (parts.length === 2) {
        clock = 135;
        abort.abort();
      }
    }
    assert.deepEqual(Buffer.concat(parts),body);
    return new Response("ok");
  };
  const start = performance.now();
  await Promise.all([q.fetch("unused",{body}, transport), q.fetchClaude("unused",{body},transport),
    assert.rejects(q.fetch("unused",{body, signal:abort.signal},transport), {name:"AbortError"})]);
  const done = logs.filter(x => x.state === "complete");
  assert.equal(done.length,2);
  assert.ok(done.every(x => x.limit_mbps === 20 && x.adaptive_min_mbps === 3 && x.adaptive_last_mbps === 3));
  assert.ok(performance.now()-start >= 200);
  console.log("shared adaptive pilot", logs, "ms", performance.now()-start);
});

test("private budget reader feeds real queue and expires", {skip:process.env.WAN_VM_PILOT !== "1"}, async () => {
  const budget = adaptiveBudget({MODEL_ROUTER_ADAPTIVE_UPLOAD:"1"});
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(budget(),20);
  const logs = [];
  const queue = createNativeUpload(20, undefined, x => logs.push(x), budget);
  const body = Buffer.alloc(5000000, 42);
  const start = performance.now();
  const transport = async (_, init) => {
    let n = 0;
    for await (const chunk of init.body) n += chunk.length;
    assert.equal(n, body.length);
    return new Response("ok");
  };
  await Promise.all([queue.fetch,queue.fetchClaude].map(send => send("unused",{body, signal:AbortSignal.timeout(45000)},transport)));
  assert.ok(logs.length === 2 && logs.every(x => x.adaptive_min_mbps === 3 && x.limit_mbps === 20));
  console.log("10MB combined pilot", performance.now()-start, logs);
});
