// A scripted pi RPC child for tests: JSONL in, JSONL out, no model.
// Env knobs: FAKE_LOG (append every record it sees), FAKE_UI_REQUEST=1,
// FAKE_CRASH=1, FAKE_HISTORY=1. Arg knob: --exit-after-start.
import fs from "node:fs";

const args = process.argv.slice(2);
const logPath = process.env.FAKE_LOG || "";
const log = (record) => {
  if (logPath) fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`);
};
log({ spawn: true, pid: process.pid, args });

const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const textResult = (text) => ({ content: [{ type: "text", text }], details: {} });

let buffer = "";
let streaming = false;
let runTimer = null;
let model = { id: "fake-model", name: "Fake One", provider: "fake" };
let thinkingLevel = "off";
const queued = { steering: [], followUp: [] };
let freshSession = false;
let contextTokens = Number(process.env.FAKE_CONTEXT_TOKENS || 0);
const queueUpdate = () => out({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });

function respond(cmd, data, success = true, error) {
  const record = { type: "response", id: cmd.id, command: cmd.type, success };
  if (success) record.data = data;
  else record.error = error;
  out(record);
}

function historyMessages() {
  return [
    { role: "user", content: "old question", timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "pondering" },
        { type: "text", text: "old answer" },
        { type: "toolCall", id: "h1", name: "bash", arguments: { command: "pwd" } },
      ],
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "h1",
      toolName: "bash",
      content: [{ type: "text", text: "/home" }],
      isError: false,
      timestamp: 3,
    },
  ];
}

function runTurn(messageText = "") {
  streaming = true;
  out({ type: "agent_start" });
  out({ type: "turn_start" });
  out({
    type: "message_start",
    message: { role: "user", content: messageText, timestamp: 1 },
  });
  runTimer = setTimeout(() => {
    runTimer = null;
    if (process.env.FAKE_ERROR === "1") {
      out({
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429: quota reached" },
      });
      out({ type: "agent_end", messages: [], willRetry: false });
      out({ type: "agent_settled", aborted: false });
      streaming = false;
      return;
    }
    out({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" },
    });
    out({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo\u2028world" },
    });
    out({
      type: "message_update",
      assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hello\u2028world" },
    });
    out({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
    out({
      type: "tool_execution_update",
      toolCallId: "c1",
      toolName: "bash",
      partialResult: textResult("par"),
    });
    out({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      result: textResult("file.txt"),
      isError: false,
      durationMs: 7,
    });
    out({ type: "turn_end", message: {}, toolResults: [] });
    out({ type: "agent_end", messages: [], willRetry: false });
    out({ type: "agent_settled", aborted: false });
    streaming = false;
    if (queued.followUp.length) {
      const next = queued.followUp.shift();
      queueUpdate();
      runTurn(next);
    }
    if (process.env.FAKE_CRASH === "1") process.exit(3);
  }, 20);
}

function handle(cmd) {
  if (cmd.type === "get_state") {
    respond(cmd, {
      sessionFile: process.env.FAKE_SESSION_FILE || "/tmp/fake-session.jsonl",
      sessionId: "s1",
      isStreaming: streaming,
      messageCount: 0,
      model,
      thinkingLevel,
    });
    if (args.includes("--exit-after-start")) setTimeout(() => process.exit(3), 5);
    if (process.env.FAKE_UI_REQUEST === "1") {
      out({ type: "extension_ui_request", id: "e1", method: "confirm", title: "Run it?" });
    }
    return;
  }
  if (cmd.type === "get_messages") {
    respond(cmd, { messages: freshSession ? [] : historyMessages() });
    return;
  }
  if (cmd.type === "switch_session") {
    if (process.env.FAKE_SWITCH_CANCELLED === "1") {
      respond(cmd, { cancelled: true });
      return;
    }
    freshSession = true;
    respond(cmd, { cancelled: false });
    return;
  }
  if (cmd.type === "new_session") {
    if (process.env.FAKE_NEW_CANCELLED === "1") {
      respond(cmd, { cancelled: true });
      return;
    }
    freshSession = true;
    queued.steering.length = 0;
    queued.followUp.length = 0;
    respond(cmd, { cancelled: false });
    queueUpdate();
    return;
  }
  if (cmd.type === "get_available_models") {
    respond(cmd, {
      models: [
        { id: "fake-model", name: "Fake One", provider: "fake" },
        { id: "other-model", name: "Other", provider: "fake" },
      ],
    });
    return;
  }
  if (cmd.type === "get_available_thinking_levels") {
    respond(cmd, { levels: ["off", "low", "high"] });
    return;
  }
  if (cmd.type === "set_model") {
    model = { id: cmd.modelId, name: cmd.modelId, provider: cmd.provider };
    respond(cmd, model);
    return;
  }
  if (cmd.type === "set_thinking_level") {
    thinkingLevel = cmd.level;
    respond(cmd, {});
    return;
  }
  if (cmd.type === "abort") {
    if (runTimer) {
      clearTimeout(runTimer);
      runTimer = null;
    }
    streaming = false;
    out({ type: "agent_settled", aborted: true });
    respond(cmd, {});
    return;
  }
  if (cmd.type === "get_session_stats") {
    respond(cmd, {
      sessionId: "s1",
      contextUsage: { tokens: contextTokens || null, contextWindow: 200000, percent: null },
    });
    return;
  }
  if (cmd.type === "compact") {
    const before = contextTokens;
    contextTokens = 0;
    respond(cmd, { summary: "compacted", firstKeptEntryId: "x", tokensBefore: before, estimatedTokensAfter: 100 });
    out({ type: "compaction_start", reason: "manual" });
    out({ type: "compaction_end", result: {}, aborted: false });
    return;
  }
  if (cmd.type === "prompt") {
    if (streaming && !cmd.streamingBehavior) {
      respond(cmd, null, false, "agent is busy");
      return;
    }
    respond(cmd, { disposition: streaming ? "queued" : "started" });
    if (streaming) {
      queued.followUp.push(cmd.message);
      queueUpdate();
      return;
    }
    runTurn(cmd.message);
  }
  if (cmd.type === "steer") {
    queued.steering.push(cmd.message);
    respond(cmd, { disposition: "queued" });
    queueUpdate();
  }
  if (cmd.type === "clear_queue") {
    const cleared = { steering: [...queued.steering], followUp: [...queued.followUp] };
    queued.steering.length = 0;
    queued.followUp.length = 0;
    respond(cmd, cleared);
    queueUpdate();
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch {
      continue;
    }
    log({ cmd });
    handle(cmd);
  }
});
