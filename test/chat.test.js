import test from "node:test";
import assert from "node:assert/strict";
import { ChatSession } from "../src/core/chat.js";

const session = (now = () => 1000) => new ChatSession({ now });

test("a user message is appended and does not open an assistant message", () => {
  const s = session();
  s.addUser("hello");
  const snap = s.snapshot();
  assert.equal(snap.messages.length, 1);
  assert.equal(snap.messages[0].role, "user");
  assert.equal(snap.messages[0].blocks[0].text, "hello");
  assert.equal(snap.status, "idle");
});

test("text deltas accumulate into one block and text_end is authoritative", () => {
  const s = session();
  s.addUser("hi");
  s.apply({ type: "turn_started" });
  s.apply({ type: "text_delta", index: 0, text: "Hel" });
  s.apply({ type: "text_delta", index: 0, text: "lo" });
  s.apply({ type: "text_end", index: 0, text: "Hello!" });
  const blocks = s.snapshot().messages.at(-1).blocks;
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "text");
  assert.equal(blocks[0].text, "Hello!");
  assert.equal(blocks[0].done, true);
});

test("thinking and text blocks interleave by content index", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "thinking_delta", index: 0, text: "hmm" });
  s.apply({ type: "text_delta", index: 1, text: "answer" });
  s.apply({ type: "thinking_end", index: 0, text: "hmm." });
  const blocks = s.snapshot().messages.at(-1).blocks;
  assert.deepEqual(blocks.map((b) => b.kind), ["thinking", "text"]);
  assert.equal(blocks[0].text, "hmm.");
  assert.equal(blocks[1].text, "answer");
});

test("a tool call moves running -> ok with output and duration", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "tool_start", callId: "c1", name: "bash", args: { command: "ls" } });
  s.apply({ type: "tool_update", callId: "c1", output: "partial" });
  s.apply({
    type: "tool_end",
    callId: "c1",
    output: "file.txt",
    isError: false,
    durationMs: 12,
  });
  const tool = s.snapshot().messages.at(-1).blocks[0];
  assert.equal(tool.kind, "tool");
  assert.equal(tool.status, "ok");
  assert.equal(tool.output, "file.txt");
  assert.equal(tool.durationMs, 12);
  assert.equal(tool.startedAt, 1000);
});

test("a failed tool is marked error", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "tool_start", callId: "c1", name: "bash", args: {} });
  s.apply({ type: "tool_end", callId: "c1", output: "boom", isError: true, durationMs: 3 });
  assert.equal(s.snapshot().messages.at(-1).blocks[0].status, "error");
});

test("tools without call ids stay distinct and pair with their ends in order", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "tool_start", name: "bash", args: {} });
  s.apply({ type: "tool_start", name: "read", args: {} });
  s.apply({ type: "tool_end", output: "one", isError: false });
  s.apply({ type: "tool_end", output: "two", isError: true });
  const tools = s.snapshot().messages.at(-1).blocks.filter((b) => b.kind === "tool");
  assert.equal(tools.length, 2);
  assert.deepEqual(tools.map((t) => [t.name, t.output, t.status]), [
    ["bash", "one", "ok"],
    ["read", "two", "error"],
  ]);
  // an id-less end with nothing running is dropped, not a crash
  s.apply({ type: "tool_end", output: "ghost", isError: false });
  assert.equal(s.snapshot().messages.at(-1).blocks.filter((b) => b.kind === "tool").length, 2);
});

test("a retry-delivered user message keeps its retry kind in the transcript", () => {
  const s = session();
  s.apply({ type: "user_message", text: "do it" });
  s.apply({ type: "user_message", text: "do it", kind: "retry" });
  const kinds = s.snapshot().messages.filter((m) => m.role === "user").map((m) => m.blocks[0].kind);
  assert.deepEqual(kinds, ["text", "retry"]);
});

test("turn_started means working and settled returns to idle and closes blocks", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "text_delta", index: 0, text: "x" });
  assert.equal(s.status, "working");
  s.apply({ type: "settled", aborted: false });
  assert.equal(s.status, "idle");
  assert.equal(s.snapshot().messages.at(-1).blocks[0].done, true);
});

test("a second turn starts a new assistant message", () => {
  const s = session();
  s.addUser("one");
  s.apply({ type: "turn_started" });
  s.apply({ type: "text_delta", index: 0, text: "a" });
  s.apply({ type: "settled" });
  s.addUser("two");
  s.apply({ type: "turn_started" });
  s.apply({ type: "text_delta", index: 0, text: "b" });
  const messages = s.snapshot().messages;
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
});

test("engine_error sets error status and appends a notice", () => {
  const s = session();
  s.apply({ type: "engine_error", message: "pi exited" });
  const snap = s.snapshot();
  assert.equal(snap.status, "error");
  assert.equal(snap.messages.at(-1).role, "system");
  assert.equal(snap.messages.at(-1).blocks[0].text, "pi exited");
});

test("a notice during an assistant message stays in that message", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "notice", level: "warning", text: "auto-approved: confirm" });
  const blocks = s.snapshot().messages.at(-1).blocks;
  assert.equal(blocks.at(-1).kind, "notice");
  assert.equal(blocks.at(-1).level, "warning");
});

test("queue updates are visible in the snapshot", () => {
  const s = session();
  s.apply({ type: "queue_update", steering: ["a"], followUp: ["b"] });
  assert.deepEqual(s.snapshot().queue, { steering: ["a"], followUp: ["b"] });
});

test("a user_message event from history becomes a user message", () => {
  const s = session();
  s.apply({ type: "user_message", text: "from disk" });
  assert.equal(s.snapshot().messages[0].role, "user");
  assert.equal(s.snapshot().messages[0].blocks[0].text, "from disk");
});

test("a steering message is marked and does not interrupt the current assistant message", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "text_delta", index: 0, text: "working" });
  s.apply({ type: "user_message", text: "change direction", kind: "steer" });
  s.apply({ type: "text_delta", index: 0, text: " more" });
  const snap = s.snapshot();
  const user = snap.messages.find((m) => m.role === "user");
  assert.equal(user.blocks[0].kind, "steer");
  const assistant = snap.messages.find((m) => m.role === "assistant");
  assert.equal(assistant.blocks[0].text, "working more");
});

test("session_reset clears messages, queue and status", () => {
  const s = session();
  s.addUser("old");
  s.apply({ type: "turn_started" });
  s.apply({ type: "queue_update", steering: ["a"], followUp: [] });
  s.apply({ type: "session_reset" });
  const snap = s.snapshot();
  assert.deepEqual(snap.messages, []);
  assert.deepEqual(snap.queue, { steering: [], followUp: [] });
  assert.equal(snap.status, "idle");
});

test("an engine crash closes a running tool as interrupted, not forever-running", () => {
  const s = session();
  s.apply({ type: "turn_started" });
  s.apply({ type: "tool_start", callId: "c9", name: "bash", args: { command: "sleep 99" } });
  s.apply({ type: "engine_status", status: "error" });
  const tool = s.snapshot().messages.at(-1).blocks[0];
  assert.equal(tool.status, "error");
  assert.match(tool.output, /interrupted/);
});

test("delivery removes the matching entry from the queue snapshot", () => {
  const s = session();
  s.apply({ type: "queue_update", steering: ["s"], followUp: ["f1", "f2"] });
  s.apply({ type: "user_message", text: "f1" });
  assert.deepEqual(s.snapshot().queue, { steering: ["s"], followUp: ["f2"] });
  s.apply({ type: "user_message", text: "s", kind: "steer" });
  assert.deepEqual(s.snapshot().queue, { steering: [], followUp: ["f2"] });
});

test("ids are unique and stable across messages", () => {
  const s = session();
  s.addUser("a");
  s.apply({ type: "turn_started" });
  s.addUser("b");
  const ids = s.snapshot().messages.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
});
