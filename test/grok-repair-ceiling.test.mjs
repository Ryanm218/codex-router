import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyRepairReadError,
  consumeResponsesStreamForTest as consume,
} from "../src/grok-oauth-forwarder.mjs";
import { openPort } from "./port-pool.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL_KEY = "test-grok-internal-service-key-with-sufficient-length";
const auth = { Authorization: `Bearer ${INTERNAL_KEY}`, "Content-Type": "application/json" };
const encoder = new TextEncoder();

function sse(events) {
  return `${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
}

const textDelta = (delta) => sse([{ type: "response.output_text.delta", delta }]);
const completed = sse([{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }]);

// A reader driven by a script: each step is [delayMs, text] or "silent".
function scriptedBody(steps, { cancel } = {}) {
  let index = 0;
  let cancelled = false;
  const reader = {
    async read() {
      if (cancelled) return { done: true, value: undefined };
      if (index >= steps.length) return { done: true, value: undefined };
      const step = steps[index++];
      if (step === "silent") return new Promise(() => {});
      const [delay, text] = step;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      return { done: false, value: encoder.encode(text) };
    },
    cancel() {
      cancelled = true;
      return cancel ? cancel() : Promise.resolve();
    },
  };
  return { getReader: () => reader };
}

function repeating(delay, text, count = 100_000) {
  return Array.from({ length: count }, () => [delay, text]);
}

async function outcome(promise, limitMs = 2_000) {
  const started = performance.now();
  let timer;
  try {
    const value = await Promise.race([
      promise.then(() => ({ ok: true }), (error) => ({ ok: false, error })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), limitMs);
      }),
    ]);
    return { ...value, ms: performance.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function assertCeiling(result, reason) {
  assert.equal(result.timeout, undefined, "stream did not end");
  assert.equal(result.ok, false);
  assert.equal(result.error?.name, "GrokRepairCeilingError");
  assert.equal(result.error?.code, "grok_repair_ceiling");
  assert.equal(result.error?.reason, reason);
}

const repairOpts = (extra) => ({ progressIdle: true, idleMs: 0, maxMs: 0, maxBytes: 0, ...extra });

test("repair idle fires first when it is the earlier deadline", async () => {
  const result = await outcome(consume(scriptedBody(["silent"]), () => {}, repairOpts({ idleMs: 100, maxMs: 1_000 })));
  assert.equal(result.ok, false);
  assert.equal(result.error?.name, "GrokRepairIdleError");
  assert.ok(result.ms < 500, `${result.ms}ms`);
});

test("repair ceiling fires first when it is the earlier deadline", async () => {
  const result = await outcome(consume(scriptedBody(["silent"]), () => {}, repairOpts({ idleMs: 1_000, maxMs: 100 })));
  assertCeiling(result, "time");
  assert.ok(result.ms < 500, `${result.ms}ms`);
});

test("equal idle and ceiling deadlines report the ceiling", async () => {
  const result = await outcome(consume(scriptedBody(["silent"]), () => {}, repairOpts({ idleMs: 100, maxMs: 100 })));
  assertCeiling(result, "time");
});

test("progress that keeps resetting the idle still ends at the ceiling", async () => {
  const result = await outcome(consume(scriptedBody(repeating(10, textDelta("x"))), () => {}, repairOpts({ idleMs: 200, maxMs: 150 })));
  assertCeiling(result, "time");
  assert.ok(result.ms < 500, `${result.ms}ms`);
});

test("a disabled ceiling lets a long progressing repair complete", async () => {
  const steps = [...repeating(10, textDelta("x"), 40), [0, completed]];
  const result = await outcome(consume(scriptedBody(steps), () => {}, repairOpts({ idleMs: 200, maxMs: 0 })));
  assert.equal(result.ok, true, String(result.error));
  assert.ok(result.ms > 300, `${result.ms}ms`);
});

test("a disabled idle still ends a silent repair at the ceiling", async () => {
  const result = await outcome(consume(scriptedBody(["silent"]), () => {}, repairOpts({ idleMs: 0, maxMs: 100 })));
  assertCeiling(result, "time");
});

test("an unfinished frame that grows past the byte cap ends the repair", async () => {
  const steps = [
    [0, 'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","delta":"'],
    ...repeating(1, "x".repeat(300), 20),
  ];
  const result = await outcome(consume(scriptedBody(steps), () => {}, repairOpts({ maxBytes: 1_000 })));
  assertCeiling(result, "bytes");
});

test("a snapshot payload past the byte cap ends the repair", async () => {
  const snapshot = sse([{
    type: "response.output_item.done",
    item: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "y".repeat(2_000) }) },
  }]);
  let dispatched = 0;
  const result = await outcome(consume(scriptedBody([[0, snapshot], [0, completed]]), () => (dispatched += 1), repairOpts({ maxBytes: 1_000 })));
  assertCeiling(result, "bytes");
  assert.equal(dispatched, 0, "a chunk that crosses the cap must not be dispatched");
});

test("a disabled byte cap lets a large repair complete", async () => {
  const steps = [[0, textDelta("z".repeat(3_000))], [0, completed]];
  const result = await outcome(consume(scriptedBody(steps), () => {}, repairOpts({ maxBytes: 0 })));
  assert.equal(result.ok, true, String(result.error));
});

test("a terminal that arrives before the ceiling is honored", async () => {
  const steps = [[30, textDelta("answer") + completed], "silent"];
  const types = [];
  const result = await outcome(consume(scriptedBody(steps), (event) => types.push(event.type), repairOpts({ idleMs: 1_000, maxMs: 200 })));
  assert.equal(result.ok, true, String(result.error));
  assert.deepEqual(types, ["response.output_text.delta", "response.completed"]);
});

test("a cancel that never settles does not delay the ceiling", async () => {
  const body = scriptedBody(["silent"], { cancel: () => new Promise(() => {}) });
  const result = await outcome(consume(body, () => {}, repairOpts({ idleMs: 0, maxMs: 100 })));
  assertCeiling(result, "time");
  assert.ok(result.ms < 500, `${result.ms}ms`);
});

test("continuously ready reads end at the ceiling without any timer firing", () => {
  // A reader that always resolves in a microtask would starve a same-thread
  // timer if the pre-read ceiling check were missing, so the watchdog is the
  // parent process.
  const script = `
    import { consumeResponsesStreamForTest as consume } from ${JSON.stringify(path.join(root, "src", "grok-oauth-forwarder.mjs"))};
    const chunk = new TextEncoder().encode(${JSON.stringify(textDelta("r"))});
    const reader = { read: () => Promise.resolve({ done: false, value: chunk }), cancel: () => Promise.resolve() };
    try {
      await consume({ getReader: () => reader }, () => {}, { progressIdle: true, idleMs: 0, maxMs: 100, maxBytes: 0 });
      process.exit(2);
    } catch (error) {
      process.exit(error?.name === "GrokRepairCeilingError" && error?.reason === "time" ? 0 : 3);
    }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    env: { ...process.env, MODEL_ROUTER_QUIET: "1" },
    timeout: 5_000,
    encoding: "utf8",
  });
  assert.equal(result.signal, null, "child was killed by the watchdog: the pre-read ceiling check is missing");
  assert.equal(result.status, 0, result.stderr);
});

test("abort wins over a coinciding repair ceiling or idle", () => {
  const ceiling = Object.assign(new Error("ceiling"), { name: "GrokRepairCeilingError", code: "grok_repair_ceiling" });
  const idle = Object.assign(new Error("idle"), { name: "GrokRepairIdleError", code: "grok_repair_idle" });
  const other = new TypeError("socket");
  const aborted = AbortSignal.abort();
  const live = new AbortController().signal;
  assert.equal(classifyRepairReadError(ceiling, aborted), "abort");
  assert.equal(classifyRepairReadError(idle, aborted), "abort");
  assert.equal(classifyRepairReadError(other, aborted), "abort");
  assert.equal(classifyRepairReadError(ceiling, live), "ceiling");
  assert.equal(classifyRepairReadError(idle, live), "idle");
  assert.equal(classifyRepairReadError(other, live), "other");
});

// ---- Forwarder end to end ----

async function mockBackend(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, port: server.address().port };
}

function startForwarder(port, backendPort, authPath, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(root, "src", "grok-oauth-forwarder.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      MODEL_ROUTER_TARGET: "codex",
      MODEL_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
      MODEL_ROUTER_GROK_OAUTH_PORT: String(port),
      GROK_CLI_CHAT_PROXY_BASE_URL: `http://127.0.0.1:${backendPort}`,
      GROK_CLI: path.join(root, "test", "fixtures", "missing-grok-cli"),
      GROK_AUTH_PATH: authPath,
      MODEL_ROUTER_QUIET: "1",
      ...extraEnv,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  child.testErrors = () => errors;
  return child;
}

function writeSession(dir) {
  const authPath = path.join(dir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({ "https://auth.x.ai::test-client-id": { key: "fake-access" } }),
    { mode: 0o600 },
  );
  return authPath;
}

async function waitHealth(base, child) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`exited: ${child.testErrors()}`);
    try {
      const response = await fetch(`${base}/health`, { headers: auth });
      if (response.ok) return;
    } catch {
      // The listener is still coming up.
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`health timeout: ${child.testErrors()}`);
}

async function waitChildError(child, pattern, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const errors = child.testErrors();
    if (pattern.test(errors)) return errors;
    if (child.exitCode !== null) throw new Error(`exited before log marker: ${errors}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`stderr marker timeout: ${child.testErrors()}`);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
}

function chatCompletionErrorFrames(body) {
  return String(body)
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) => {
      const dataLine = block.split(/\r?\n/).find((line) => line.startsWith("data:"));
      if (!dataLine) return [];
      try {
        const json = JSON.parse(dataLine.slice(5).trim());
        return json.error ? [json.error] : [];
      } catch {
        return [];
      }
    });
}

const toolMessages = [
  { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "exec_command", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c1", content: "tool output" },
];
const tools = [{ type: "function", function: { name: "exec_command", parameters: { type: "object" } } }];
const afterToolBody = { model: "grok-4.7", messages: toolMessages, tools, stream: true };
const optionalBody = { model: "grok-4.7", messages: [{ role: "user", content: "continue the task" }], tools, stream: true };

function progressOnlyAttempt(text = "Status only.") {
  return sse([
    { type: "response.output_text.delta", delta: text },
    { type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 500 } } },
  ]);
}

// Runs one forwarder request whose repair body is produced by `repair(res)`.
async function withRepair({ env, body = afterToolBody, repair, first = progressOnlyAttempt() }, run) {
  let inbound = 0;
  const held = [];
  const backend = await mockBackend(async (_req, res) => {
    inbound += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (inbound === 1) {
      res.end(first);
      return;
    }
    res.flushHeaders();
    held.push(res);
    repair(res);
  });
  const port = await openPort();
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-repair-ceiling-"));
  const child = startForwarder(port, backend.port, writeSession(dir), env);
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitHealth(base, child);
    await run({ base, child, body, inbound: () => inbound });
  } finally {
    for (const res of held) res.destroy();
    await stop(child);
    await new Promise((resolve) => backend.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeEvery(res, ms, text) {
  const timer = setInterval(() => res.write(text), ms);
  res.once("close", () => clearInterval(timer));
}

async function postWithin(base, body, limitMs, message) {
  const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  return Promise.race([
    response.text(),
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), limitMs)),
  ]);
}

test("a strict repair streaming withheld text forever ends at the ceiling", async () => {
  await withRepair({
    env: { CODEX_ROUTER_GROK_REPAIR_IDLE_MS: "200", CODEX_ROUTER_GROK_REPAIR_MAX_MS: "300" },
    repair: (res) => writeEvery(res, 40, textDelta("runaway ")),
  }, async ({ base, child, body }) => {
    const text = await postWithin(base, body, 2_000, "withheld text repair was still open past the ceiling");
    const errors = chatCompletionErrorFrames(text);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "grok_repair_ceiling");
    assert.doesNotMatch(text, /\[DONE\]|runaway/);
    await waitChildError(child, /repair-ceiling=true reason=time/);
  });
});

test("a strict repair streaming withheld tool arguments forever ends at the ceiling", async () => {
  await withRepair({
    env: { CODEX_ROUTER_GROK_REPAIR_IDLE_MS: "200", CODEX_ROUTER_GROK_REPAIR_MAX_MS: "300" },
    repair: (res) => {
      res.write(sse([{ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "call_1", name: "exec_command", arguments: "" } }]));
      writeEvery(res, 40, sse([{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc1", delta: "loop" }]));
    },
  }, async ({ base, body }) => {
    const text = await postWithin(base, body, 2_000, "withheld tool repair was still open past the ceiling");
    const errors = chatCompletionErrorFrames(text);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "grok_repair_ceiling");
    assert.doesNotMatch(text, /\[DONE\]|"tool_calls"|looploop/);
  });
});

test("a strict repair past the byte cap ends with the ceiling frame", async () => {
  await withRepair({
    env: { CODEX_ROUTER_GROK_REPAIR_IDLE_MS: "5000", CODEX_ROUTER_GROK_REPAIR_MAX_MS: "0", CODEX_ROUTER_GROK_REPAIR_MAX_BYTES: "2000" },
    repair: (res) => writeEvery(res, 20, textDelta("b".repeat(200))),
  }, async ({ base, child, body }) => {
    const text = await postWithin(base, body, 2_000, "byte-capped repair was still open");
    const errors = chatCompletionErrorFrames(text);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "grok_repair_ceiling");
    await waitChildError(child, /repair-ceiling=true reason=bytes/);
  });
});

test("an optional repair that hits the ceiling keeps the first answer", async () => {
  await withRepair({
    env: { CODEX_ROUTER_GROK_REPAIR_IDLE_MS: "200", CODEX_ROUTER_GROK_REPAIR_MAX_MS: "300" },
    body: optionalBody,
    first: progressOnlyAttempt("Short plan."),
    repair: (res) => writeEvery(res, 40, textDelta("runaway ")),
  }, async ({ base, child, body, inbound }) => {
    const text = await postWithin(base, body, 2_000, "optional repair was still open past the ceiling");
    assert.equal(inbound(), 2);
    assert.match(text, /Short plan\./);
    assert.match(text, /"finish_reason":"stop"/);
    assert.doesNotMatch(text, /grok_repair_ceiling|runaway/);
    await waitChildError(child, /repair-ceiling=true reason=time/);
  });
});

test("a repair that completes inside both bounds releases its tool call", async () => {
  await withRepair({
    env: { CODEX_ROUTER_GROK_REPAIR_IDLE_MS: "2000", CODEX_ROUTER_GROK_REPAIR_MAX_MS: "2000", CODEX_ROUTER_GROK_REPAIR_MAX_BYTES: "100000" },
    repair: (res) => {
      res.end(sse([
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "call_1", name: "exec_command", arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc1", delta: "{\"cmd\":\"ls\"}" },
        { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc1", arguments: "{\"cmd\":\"ls\"}" },
        { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "call_1", name: "exec_command", arguments: "{\"cmd\":\"ls\"}" } },
        { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } },
      ]));
    },
  }, async ({ base, child, body }) => {
    const text = await postWithin(base, body, 2_000, "completed repair did not finish");
    assert.equal(chatCompletionErrorFrames(text).length, 0);
    assert.match(text, /exec_command/);
    assert.match(text, /\\"cmd\\":\\"ls\\"/);
    assert.doesNotMatch(child.testErrors(), /repair-ceiling=true/);
  });
});

test("a client abort during a withheld repair is not relabeled as the ceiling", async () => {
  await withRepair({
    env: { CODEX_ROUTER_GROK_REPAIR_IDLE_MS: "5000", CODEX_ROUTER_GROK_REPAIR_MAX_MS: "300" },
    repair: (res) => {
      res.write(sse([{ type: "response.reasoning_summary_text.delta", delta: "repair-opened" }]));
      writeEvery(res, 40, textDelta("runaway "));
    },
  }, async ({ base, child, body }) => {
    const client = new AbortController();
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: auth,
      signal: client.signal,
      body: JSON.stringify(body),
    });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const deadline = Date.now() + 2_000;
    while (!seen.includes("repair-opened")) {
      if (Date.now() > deadline) throw new Error("repair body never started");
      const { value, done } = await reader.read();
      if (done) throw new Error("repair body ended before the client abort");
      seen += decoder.decode(value, { stream: true });
    }
    client.abort();
    await reader.read().catch(() => {});
    await waitChildError(child, /AbortError/);
    // Wait past the ceiling so a mislabeled ceiling would have been logged.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.doesNotMatch(child.testErrors(), /repair-ceiling=true/);
    assert.doesNotMatch(seen, /grok_repair_ceiling/);
  });
});
