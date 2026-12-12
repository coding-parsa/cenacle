import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PiEngine, createJsonlReader, mapHistory, mapSessionEvent, newestSession } from "../src/adapters/pi-engine.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, "fixtures", "fake-pi.js");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pidesk-mini-"));
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const engines = [];
afterEach(async () => {
  while (engines.length) await engines.pop().stop();
});

function makeEngine({ env = {}, args = [], restartDelayMs = 20 } = {}) {
  const dir = tempDir();
  const log = path.join(dir, "fake.log");
  const engine = new PiEngine({
    name: "test",
    cwd: dir,
    sessionDir: path.join(dir, "sessions"),
    bin: process.execPath,
    binArgs: [fake, ...args],
    env: { FAKE_LOG: log, ...env },
    restartDelayMs,
    requestTimeoutMs: 2000,
  });
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  engines.push(engine);
  return { engine, dir, log };
}

async function waitForLog(file, predicate, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = readLog(file).find(predicate);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for the fake log");
}

function waitFor(engine, predicate, ms = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("timed out waiting for event"));
    }, ms);
    const off = engine.onEvent((event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      off();
      resolve(event);
    });
  });
}

test("jsonl reader splits only on LF, strips CR, keeps U+2028 and split utf-8", () => {
  const records = [];
  const read = createJsonlReader((record) => records.push(record));
  const payload = Buffer.from(`${JSON.stringify({ type: "a", text: "سلام\u2028x" })}\r\n`);
  const cut = 1; // inside the first multi-byte character
  read(payload.subarray(0, cut));
  read(payload.subarray(cut));
  read(Buffer.from(`${JSON.stringify({ type: "b" })}\n`));
  assert.equal(records.length, 2);
  assert.equal(records[0].text, "سلام\u2028x");
  assert.equal(records[1].type, "b");
});

test("newestSession finds the newest .jsonl and ignores the rest", () => {
  const dir = tempDir();
  assert.equal(newestSession(dir), null);
  fs.writeFileSync(path.join(dir, "old.jsonl"), "{}");
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  const newer = path.join(dir, "new.jsonl");
  fs.writeFileSync(newer, "{}");
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, "old.jsonl"), past, past);
  assert.equal(newestSession(dir), newer);
});

test("start handshakes with get_state", async () => {
  const { engine, log } = makeEngine();
  const state = await engine.start();
  assert.equal(state.sessionId, "s1");
  const cmds = readLog(log).filter((entry) => entry.cmd).map((entry) => entry.cmd.type);
  assert.ok(cmds.includes("get_state"));
  await engine.stop();
});

test("model and thinking selection round-trip through pi", async () => {
  const { engine } = makeEngine();
  await engine.start();
  assert.equal(engine.selectionSnapshot().model.id, "fake-model");
  assert.equal(engine.selectionSnapshot().thinkingLevel, "off");

  const models = await engine.availableModels();
  assert.deepEqual(models.map((model) => model.id), ["fake-model", "other-model"]);
  assert.deepEqual(await engine.availableThinkingLevels(), ["off", "low", "high"]);

  const afterModel = await engine.setModel("fake", "other-model");
  assert.equal(afterModel.model.id, "other-model");
  const afterThinking = await engine.setThinkingLevel("high");
  assert.equal(afterThinking.thinkingLevel, "high");
  assert.equal(engine.selectionSnapshot().model.id, "other-model");
});

test("a prompt streams text, thinking and tool events as domain events", async () => {
  const { engine } = makeEngine();
  const events = [];
  engine.onEvent((event) => events.push(event));
  await engine.start();
  const settled = waitFor(engine, (event) => event.type === "settled");
  const result = await engine.prompt("hello");
  assert.deepEqual(result, { disposition: "started" });
  await settled;
  const types = events.map((event) => event.type);
  for (const wanted of ["user_message", "turn_started", "text_delta", "text_end", "tool_start", "tool_update", "tool_end", "turn_ended", "settled"]) {
    assert.ok(types.includes(wanted), `missing ${wanted}`);
  }
  assert.equal(events.filter((e) => e.type === "text_delta").map((e) => e.text).join(""), "Hello\u2028world");
  const toolEnd = events.find((event) => event.type === "tool_end");
  assert.equal(toolEnd.output, "file.txt");
  assert.equal(toolEnd.durationMs, 7);
  await engine.stop();
});

test("steer and clear_queue round-trip through pi", async () => {
  const { engine, log } = makeEngine();
  await engine.start();
  const result = await engine.steer("change direction");
  assert.equal(result.disposition, "queued");
  const cleared = await engine.clearQueue();
  assert.deepEqual(cleared, { steering: ["change direction"], followUp: [] });
  const cmds = readLog(log).filter((e) => e.cmd).map((e) => e.cmd.type);
  assert.ok(cmds.includes("steer") && cmds.includes("clear_queue"));
});

test("new_session resets history and can be cancelled by pi", async () => {
  const { engine } = makeEngine();
  await engine.start();
  assert.ok((await engine.history()).length > 0);
  assert.deepEqual(await engine.newSession(), { cancelled: false });
  assert.deepEqual(await engine.history(), []);

  const cancelled = makeEngine({ env: { FAKE_NEW_CANCELLED: "1" } });
  await cancelled.engine.start();
  assert.deepEqual(await cancelled.engine.newSession(), { cancelled: true });
  assert.ok((await cancelled.engine.history()).length > 0);
});

test("listSessions reads headers/names/counts and switch_session resets history", async () => {
  const { engine, dir } = makeEngine();
  const sessionsDir = path.join(dir, "sessions");
  const write = (name, name2, messages) => {
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: name, timestamp: "2026-01-01T00:00:00Z", cwd: dir }),
      ...(name2 ? [JSON.stringify({ type: "session_info", id: "i1", parentId: null, timestamp: "2026-01-01T00:00:00Z", name: name2 })] : []),
      ...Array.from({ length: messages }, () => JSON.stringify({ type: "message", id: "m", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "hi" } })),
    ];
    fs.writeFileSync(path.join(sessionsDir, `${name}.jsonl`), lines.join("\n") + "\n");
  };
  write("aaa", "Alpha work", 3);
  write("bbb", null, 1);
  const list = await engine.listSessions();
  assert.equal(list.length, 2);
  assert.equal(list.find((s) => s.id === "aaa").name, "Alpha work");
  assert.equal(list.find((s) => s.id === "aaa").messages, 3);
  assert.equal(list.find((s) => s.id === "bbb").name, null);

  await engine.start();
  assert.deepEqual(await engine.switchSession(path.join(sessionsDir, "aaa.jsonl")), { cancelled: false });
  assert.deepEqual(await engine.history(), []);
  await assert.rejects(() => engine.switchSession("/etc/passwd"), /session/);
});

test("listSessionsPage returns the newest N with a total, and always includes the current session", async () => {
  const { engine, dir } = makeEngine();
  const sessionsDir = path.join(dir, "sessions");
  for (let i = 0; i < 5; i += 1) {
    const file = path.join(sessionsDir, `s${i}.jsonl`);
    fs.writeFileSync(
      file,
      JSON.stringify({ type: "session", version: 3, id: `s${i}`, timestamp: "2026-01-01T00:00:00Z", cwd: dir }) + "\n",
    );
    const t = new Date(1_700_000_000_000 + i * 1000);
    fs.utimesSync(file, t, t);
  }
  const page = await engine.listSessionsPage(2);
  assert.equal(page.total, 5);
  assert.deepEqual(page.sessions.map((s) => s.id), ["s4", "s3"]);

  const all = await engine.listSessionsPage(0);
  assert.equal(all.total, 5);
  assert.equal(all.sessions.length, 5);

  engine.selection.sessionFile = path.join(sessionsDir, "s0.jsonl"); // oldest, outside the page
  const withCurrent = await engine.listSessionsPage(2);
  assert.equal(withCurrent.total, 5);
  assert.deepEqual(withCurrent.sessions.map((s) => s.id), ["s4", "s3", "s0"]);
});

test("a missing pi binary fails the handshake fast instead of timing out", async () => {
  const dir = tempDir();
  const engine = new PiEngine({
    bin: "/definitely/not/pi-binary-xyz",
    cwd: dir,
    sessionDir: dir,
    handshakeTimeoutMs: 30_000,
  });
  engines.push(engine);
  const startedAt = Date.now();
  await assert.rejects(() => engine.start(), /ENOENT|spawn/i);
  assert.ok(Date.now() - startedAt < 10_000, "handshake should fail fast on ENOENT");
});

test("switchSession refuses non-session files before asking pi", async () => {
  const { engine, dir } = makeEngine();
  await assert.rejects(() => engine.switchSession(path.join(dir, "sessions", "notes.txt")), /session file/);
});

test("listSessions handles a large session file without loading it whole", async () => {
  const { engine, dir } = makeEngine();
  const sessionsDir = path.join(dir, "sessions");
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "big", timestamp: "2026-01-01T00:00:00Z", cwd: dir }),
    JSON.stringify({ type: "session_info", id: "i", parentId: null, timestamp: "2026-01-01T00:00:00Z", name: "Big" }),
    ...Array.from({ length: 3000 }, () => JSON.stringify({ type: "message", id: "m", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "x".repeat(200) } })),
  ];
  fs.writeFileSync(path.join(sessionsDir, "big.jsonl"), lines.join("\n") + "\n");
  const list = await engine.listSessions();
  assert.equal(list.find((s) => s.id === "big").messages, 3000);
  assert.equal(list.find((s) => s.id === "big").name, "Big");
});

test("listSessions skips non-regular files (a FIFO would otherwise hang the read)", async () => {
  const { engine, dir } = makeEngine();
  const sessionsDir = path.join(dir, "sessions");
  execFileSync("mkfifo", [path.join(sessionsDir, "pipe.jsonl")]);
  fs.writeFileSync(
    path.join(sessionsDir, "real.jsonl"),
    JSON.stringify({ type: "session", version: 3, id: "real", timestamp: "2026-01-01T00:00:00Z", cwd: dir }) + "\n",
  );
  const list = await engine.listSessions();
  assert.deepEqual(list.map((s) => s.id), ["real"]);
});

test("listSessions tolerates invalid UTF-8 bytes in a session file", async () => {
  const { engine, dir } = makeEngine();
  const sessionsDir = path.join(dir, "sessions");
  const head = Buffer.from(JSON.stringify({ type: "session", version: 3, id: "badutf", timestamp: "2026-01-01T00:00:00Z", cwd: dir }) + "\n");
  fs.writeFileSync(path.join(sessionsDir, "bad.jsonl"), Buffer.concat([head, Buffer.from([0xff, 0xfe, 0x0a])]));
  const list = await engine.listSessions();
  assert.equal(list.find((s) => s.id === "badutf")?.id, "badutf");
});

test("an extension path is passed to pi at spawn", async () => {
  const { engine, log } = makeEngine({ args: ["--extension", "/tmp/ext.js"] });
  engine.opts.args = ["--extension", "/tmp/ext.js"];
  await engine.start();
  const spawn = readLog(log).find((entry) => entry.spawn);
  assert.ok(spawn.args.includes("--extension"));
  assert.ok(spawn.args.includes("/tmp/ext.js"));
  await engine.stop();
});

test("session stats and compact round-trip through pi", async () => {
  const { engine } = makeEngine({ env: { FAKE_CONTEXT_TOKENS: "5000" } });
  await engine.start();
  const stats = await engine.sessionStats();
  assert.equal(stats.contextUsage.tokens, 5000);
  const result = await engine.compact();
  assert.equal(result.tokensBefore, 5000);
  assert.equal(result.estimatedTokensAfter, 100);
  const after = await engine.sessionStats();
  assert.equal(after.contextUsage.tokens, null);
});

test("a prompt while streaming is queued as followUp", async () => {
  const { engine, log } = makeEngine();
  await engine.start();
  const settled = waitFor(engine, (event) => event.type === "settled");
  await engine.prompt("one");
  const second = await engine.prompt("two");
  assert.equal(second.disposition, "queued");
  await settled;
  const queued = await waitForLog(log, (entry) => entry.cmd && entry.cmd.type === "prompt" && entry.cmd.streamingBehavior);
  assert.equal(queued.cmd.streamingBehavior, "followUp");
  await engine.stop();
});

test("abort settles the running turn", async () => {
  const { engine } = makeEngine();
  await engine.start();
  const settled = waitFor(engine, (event) => event.type === "settled");
  await engine.prompt("long");
  await engine.abort();
  const event = await settled;
  assert.equal(event.aborted, true);
  await engine.stop();
});

test("extension dialogs are auto-answered and surfaced as a notice", async () => {
  const { engine, log } = makeEngine({ env: { FAKE_UI_REQUEST: "1" } });
  const notice = waitFor(engine, (event) => event.type === "notice");
  await engine.start();
  const event = await notice;
  assert.equal(event.level, "warning");
  const answer = await waitForLog(log, (entry) => entry.cmd && entry.cmd.type === "extension_ui_response");
  assert.equal(answer.cmd.confirmed, true);
  await engine.stop();
});

test("an unexpected exit emits engine_error and restarts with backoff", async () => {
  const { engine, log } = makeEngine({ args: ["--exit-after-start"] });
  const error = waitFor(engine, (event) => event.type === "engine_error", 5000);
  await engine.start();
  await error;
  await new Promise((resolve) => setTimeout(resolve, 300));
  const spawns = readLog(log).filter((entry) => entry.spawn);
  assert.ok(spawns.length >= 2, `expected a restart, saw ${spawns.length} spawns`);
  await engine.stop();
  const afterStop = readLog(log).filter((entry) => entry.spawn).length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(readLog(log).filter((entry) => entry.spawn).length, afterStop);
});

test("a model error is surfaced as a notice, never silence", async () => {
  const { engine } = makeEngine({ env: { FAKE_ERROR: "1" } });
  await engine.start();
  const notice = waitFor(engine, (event) => event.type === "notice");
  await engine.prompt("x");
  const event = await notice;
  assert.equal(event.level, "error");
  assert.match(event.text, /429/);
});

test("history maps pi messages back into domain events", async () => {
  const { engine } = makeEngine();
  await engine.start();
  const events = await engine.history();
  const types = events.map((event) => event.type);
  assert.deepEqual(types.slice(0, 2), ["user_message", "turn_started"]);
  assert.ok(types.includes("thinking_end"));
  assert.ok(types.includes("text_end"));
  assert.ok(types.includes("tool_start"));
  assert.ok(types.includes("tool_end"));
  assert.equal(types.at(-1), "settled");
  await engine.stop();
});

test("mapHistory keeps a model error visible", () => {
  const events = mapHistory([
    { role: "assistant", content: [], stopReason: "error", errorMessage: "429: quota" },
  ]);
  assert.ok(events.some((event) => event.type === "notice" && /429/.test(event.text)));
});

test("assistant message_start names the physical model that is about to run", () => {
  const events = mapSessionEvent({
    type: "message_start",
    message: { role: "assistant", provider: "opencode-go", model: "muse-ember-1.1-free", stopReason: "pending", content: [] },
  });
  assert.deepEqual(events, [
    { type: "model_selected", provider: "opencode-go", modelId: "muse-ember-1.1-free" },
  ]);
});

test("assistant message_end re-names the model and keeps error reporting", () => {
  const done = mapSessionEvent({
    type: "message_end",
    message: { role: "assistant", provider: "router", model: "subq-savant-1.4-free", stopReason: "stop", content: [] },
  });
  assert.deepEqual(done, [{ type: "model_selected", provider: "router", modelId: "subq-savant-1.4-free" }]);
  const failed = mapSessionEvent({
    type: "message_end",
    message: { role: "assistant", provider: "opencode-go", model: "muse-ember-1.1-free", stopReason: "error", errorMessage: "429 quota", content: [] },
  });
  assert.deepEqual(failed.map((e) => e.type), ["model_selected", "notice"]);
  assert.match(failed[1].text, /429/);
});

test("model events fall back to responseModel and stay silent without any model", () => {
  const fallback = mapSessionEvent({
    type: "message_start",
    message: { role: "assistant", provider: "openrouter", responseModel: "concrete-1", content: [] },
  });
  assert.deepEqual(fallback, [{ type: "model_selected", provider: "openrouter", modelId: "concrete-1" }]);
  assert.deepEqual(
    mapSessionEvent({ type: "message_start", message: { role: "assistant", provider: "x", model: "", content: [] } }),
    [],
  );
  assert.deepEqual(
    mapSessionEvent({ type: "message_start", message: { role: "user", content: "hi" } }).filter((e) => e.type === "model_selected"),
    [],
  );
  assert.deepEqual(
    mapSessionEvent({ type: "message_start", message: { role: "system", content: "sys" } }).filter((e) => e.type === "model_selected"),
    [],
  );
});

test("gateway history-rejection errors get a plain-language explanation notice", () => {
  const missing = mapSessionEvent({
    type: "message_end",
    message: {
      role: "assistant", provider: "opencode-go", model: "muse-ember-1.1-free", stopReason: "error",
      errorMessage: "opencode-go API error (400): {\"message\":\"Missing function_call_output for call_id 'call_x_fc_y'\"}",
      content: [],
    },
  });
  const explanations = missing.filter((e) => e.type === "notice" && e.level === "info");
  assert.equal(explanations.length, 1);
  assert.match(explanations[0].text, /tool call.*history|gateway/i);
  assert.match(explanations[0].text, /next model|new chat/i);

  const generic = mapSessionEvent({
    type: "message_end",
    message: {
      role: "assistant", provider: "opencode-go", model: "muse-ember-1.1-free", stopReason: "error",
      errorMessage: "opencode-go API error (400): {\"message\":\"The request contains invalid parameters.\",\"type\":\"invalid_request_error\"}",
      content: [],
    },
  });
  assert.equal(generic.filter((e) => e.type === "notice" && e.level === "info").length, 1);

  const quota = mapSessionEvent({
    type: "message_end",
    message: { role: "assistant", provider: "opencode-go", model: "m", stopReason: "error", errorMessage: "429 quota exceeded", content: [] },
  });
  assert.equal(quota.filter((e) => e.type === "notice").length, 1); // only the error itself, no explanation
});

test("mapHistory pairs a tool result with its call", () => {
  const events = mapHistory([
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
    { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "ok" }], isError: false },
  ]);
  const start = events.find((event) => event.type === "tool_start");
  const end = events.find((event) => event.type === "tool_end");
  assert.equal(start.callId, "t1");
  assert.equal(end.callId, "t1");
  assert.equal(end.output, "ok");
});
