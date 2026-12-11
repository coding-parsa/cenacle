import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActivityLog } from "../src/board/activity-log.js";

function tempLog(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activity-"));
  return { log: new ActivityLog({ dir, now: () => 1000, ...opts }), dir };
}

test("a session round-trips: prompt, turns, tools and text replay into messages", () => {
  const { log } = tempLog();
  const seq = log.sessionStart("t1", { role: "worker", name: "worker-t1", prompt: "Goal: do it" });
  assert.equal(seq, 1);
  log.recordEvent("t1", seq, { type: "turn_started" });
  log.recordEvent("t1", seq, { type: "tool_start", callId: "c1", name: "bash", args: { command: "ls" } });
  log.recordEvent("t1", seq, { type: "tool_end", callId: "c1", output: "a.txt", isError: false, durationMs: 5 });
  log.recordEvent("t1", seq, { type: "text_end", index: 0, text: "done part one" });
  log.recordEvent("t1", seq, { type: "turn_ended" });
  log.recordEvent("t1", seq, { type: "turn_started" });
  log.recordEvent("t1", seq, { type: "text_end", index: 0, text: "final report" });
  log.recordEvent("t1", seq, { type: "turn_ended" });
  log.sessionEnd("t1", seq, { outcome: "settled" });

  const read = log.read("t1");
  assert.equal(read.cardId, "t1");
  assert.equal(read.turns, 2);
  assert.equal(read.tools, 1);
  assert.equal(read.sessions.length, 1);
  const [session] = read.sessions;
  assert.equal(session.role, "worker");
  assert.equal(session.name, "worker-t1");
  assert.equal(session.prompt, "Goal: do it");
  assert.equal(session.outcome, "settled");
  assert.equal(session.turns, 2);
  assert.equal(session.tools, 1);
  const texts = session.messages.flatMap((m) => m.blocks.filter((b) => b.kind === "text").map((b) => b.text));
  assert.deepEqual(texts, ["done part one", "final report"]);
  const tool = session.messages.flatMap((m) => m.blocks).find((b) => b.kind === "tool");
  assert.equal(tool.name, "bash");
  assert.equal(tool.output, "a.txt");
  assert.equal(tool.status, "ok");
});

test("worker totals exclude red-team/merger sessions, which still appear in the log", () => {
  const { log } = tempLog();
  const worker = log.sessionStart("t2", { role: "worker", name: "worker-t2", prompt: "p" });
  log.recordEvent("t2", worker, { type: "turn_ended" });
  log.sessionEnd("t2", worker, { outcome: "settled" });
  const red = log.sessionStart("t2", { role: "redteam", name: "redteam-t2", prompt: "review" });
  log.recordEvent("t2", red, { type: "turn_ended" });
  log.recordEvent("t2", red, { type: "turn_ended" });
  log.recordEvent("t2", red, { type: "tool_start", callId: "x", name: "read", args: {} });
  log.sessionEnd("t2", red, { outcome: "settled" });

  const read = log.read("t2");
  assert.equal(read.turns, 1); // worker only
  assert.equal(read.tools, 0);
  assert.equal(read.sessions.length, 2);
  assert.equal(read.sessions[1].role, "redteam");
  assert.equal(read.sessions[1].turns, 2);
});

test("delta events are not stored; the *_end contents are enough to rebuild", () => {
  const { log } = tempLog();
  const seq = log.sessionStart("t3", { role: "worker", name: "worker-t3", prompt: "p" });
  assert.equal(log.recordEvent("t3", seq, { type: "text_delta", index: 0, text: "hel" }), false);
  assert.equal(log.recordEvent("t3", seq, { type: "thinking_delta", index: 0, text: "hmm" }), false);
  assert.equal(log.recordEvent("t3", seq, { type: "tool_update", callId: "c", output: "partial" }), false);
  log.recordEvent("t3", seq, { type: "text_end", index: 0, text: "hello" });
  log.sessionEnd("t3", seq, { outcome: "settled" });
  const read = log.read("t3");
  const texts = read.sessions[0].messages.flatMap((m) => m.blocks.filter((b) => b.kind === "text").map((b) => b.text));
  assert.deepEqual(texts, ["hello"]);
});

test("a torn last line (crash mid-write) is skipped, earlier sessions survive", () => {
  const { log, dir } = tempLog();
  const seq = log.sessionStart("t4", { role: "worker", name: "worker-t4", prompt: "p" });
  log.recordEvent("t4", seq, { type: "text_end", index: 0, text: "kept" });
  log.sessionEnd("t4", seq, { outcome: "settled" });
  fs.appendFileSync(path.join(dir, "t4.jsonl"), '{"v":1,"kind":"event","event":{"type":"text_en');
  const read = log.read("t4");
  assert.equal(read.sessions.length, 1);
  assert.equal(read.sessions[0].outcome, "settled");
});

test("an open session (no end record, server died) reads as open with its partial work", () => {
  const { log } = tempLog();
  const seq = log.sessionStart("t5", { role: "worker", name: "worker-t5", prompt: "p" });
  log.recordEvent("t5", seq, { type: "tool_start", callId: "c1", name: "write", args: { path: "a.txt" } });
  const read = log.read("t5");
  assert.equal(read.sessions[0].outcome, "open");
  const tool = read.sessions[0].messages.flatMap((m) => m.blocks).find((b) => b.kind === "tool");
  assert.equal(tool.status, "running");
});

test("oversized tool output and args are truncated in storage, with a marker", () => {
  const { log, dir } = tempLog();
  const seq = log.sessionStart("t6", { role: "worker", name: "worker-t6", prompt: "p" });
  log.recordEvent("t6", seq, {
    type: "tool_start",
    callId: "c1",
    name: "write",
    args: { path: "big.txt", content: "x".repeat(50_000) },
  });
  log.recordEvent("t6", seq, { type: "tool_end", callId: "c1", output: "y".repeat(50_000), isError: false });
  log.sessionEnd("t6", seq, { outcome: "settled" });
  const raw = fs.readFileSync(path.join(dir, "t6.jsonl"), "utf8");
  assert.ok(raw.length < 60_000, `stored log ballooned to ${raw.length} bytes`);
  assert.match(raw, /truncated/);
  const read = log.read("t6");
  const tool = read.sessions[0].messages.flatMap((m) => m.blocks).find((b) => b.kind === "tool");
  assert.ok(tool.output.length < 20_000);
  assert.match(tool.output, /truncated/);
});

test("a card id that could escape the log dir is refused and creates nothing", () => {
  const { log, dir } = tempLog();
  assert.equal(log.sessionStart("../evil", { role: "worker", name: "w", prompt: "p" }), null);
  assert.equal(log.recordEvent("../evil", 1, { type: "turn_ended" }), false);
  assert.deepEqual(log.read("../evil"), { cardId: "../evil", turns: 0, tools: 0, sessions: [] });
  assert.equal(fs.existsSync(path.join(dir, "..", "evil.jsonl")), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("nextSessionSeq continues after a restart instead of reusing seq 1", () => {
  const { log, dir } = tempLog();
  const first = log.sessionStart("t7", { role: "worker", name: "worker-t7", prompt: "p" });
  log.sessionEnd("t7", first, { outcome: "settled" });
  const reopened = new ActivityLog({ dir, now: () => 2000 });
  assert.equal(reopened.sessionStart("t7", { role: "worker", name: "worker-t7", prompt: "again" }), 2);
  assert.equal(reopened.read("t7").sessions.length, 2);
});

test("duplicate tool_start for one callId replays as a single tool block", () => {
  const { log } = tempLog();
  const seq = log.sessionStart("t8", { role: "worker", name: "worker-t8", prompt: "p" });
  log.recordEvent("t8", seq, { type: "tool_start", callId: "c1", name: "bash", args: {} });
  log.recordEvent("t8", seq, { type: "tool_start", callId: "c1", name: "bash", args: {} });
  log.recordEvent("t8", seq, { type: "tool_end", callId: "c1", output: "once", isError: false });
  log.sessionEnd("t8", seq, { outcome: "settled" });
  const tools = log.read("t8").sessions[0].messages.flatMap((m) => m.blocks).filter((b) => b.kind === "tool");
  assert.equal(tools.length, 1);
});

test("appending stops at the size cap instead of growing without bound", () => {
  const { log } = tempLog({ maxBytes: 300 });
  const seq = log.sessionStart("t9", { role: "worker", name: "worker-t9", prompt: "p" });
  let accepted = 0;
  for (let i = 0; i < 50; i += 1) {
    if (log.recordEvent("t9", seq, { type: "text_end", index: 0, text: "z".repeat(100) })) accepted += 1;
  }
  assert.ok(accepted < 50, "cap never engaged");
  assert.ok(log.read("t9").sessions.length >= 0); // still readable
});

test("an unwritable log dir degrades to no-ops, never a throw into the worker flow", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activity-file-"));
  const fileAsDir = path.join(dir, "not-a-dir");
  fs.writeFileSync(fileAsDir, "x");
  const log = new ActivityLog({ dir: fileAsDir, now: () => 1000 });
  assert.equal(log.sessionStart("t1", { role: "worker", name: "w", prompt: "p" }), null);
  assert.equal(log.recordEvent("t1", 1, { type: "turn_ended" }), false);
  assert.deepEqual(log.read("t1").sessions, []);
});
