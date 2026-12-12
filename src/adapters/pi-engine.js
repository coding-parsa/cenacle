// PiEngine: the AgentEngine port over `pi --mode rpc`. It owns the child
// process, the JSONL framing, request correlation and the translation of pi's
// session events into the domain vocabulary. Nothing above this file knows pi.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import fs from "node:fs";
import path from "node:path";

/**
 * Strict JSONL: split only on LF (U+2028/U+2029 are legal inside JSON strings),
 * strip an optional CR, decode UTF-8 across chunk boundaries.
 * @param {(record: object | null, raw?: string) => void} onRecord
 * @returns {(chunk: Buffer | string) => void}
 */
export function createJsonlReader(onRecord) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  return (chunk) => {
    buffer += decoder.write(chunk);
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        onRecord(null, line);
        continue;
      }
      onRecord(record, line);
    }
  };
}

/**
 * The newest session file in a pi session dir, or null.
 * @param {string} dir
 * @returns {string|null}
 */
export function newestSession(dir) {
  try {
    let best = null;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (!best || stat.mtimeMs > best.mtimeMs) best = { file, mtimeMs: stat.mtimeMs };
    }
    return best ? best.file : null;
  } catch {
    return null;
  }
}

/** Flatten a pi content value (string, blocks, tool result) to plain text. */
export function textOf(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("");
  if (Array.isArray(value.content)) return textOf(value.content);
  if (typeof value.content === "string") return value.content;
  if (typeof value.text === "string") return value.text;
  return "";
}

/**
 * The physical model an assistant message names (provider + model, with
 * responseModel as fallback). Under router/auto the session model stays the
 * virtual one, so this per-message naming is the only place the exact model
 * that ran is observable — present from message_start ("pending") onward.
 */
function modelSelectedEvent(message) {
  if (!message || message.role !== "assistant") return null;
  const provider = typeof message.provider === "string" && message.provider ? message.provider : null;
  const rawId = message.model || message.responseModel;
  const modelId = typeof rawId === "string" && rawId ? rawId : null;
  if (!provider || !modelId) return null;
  return { type: "model_selected", provider, modelId };
}

/**
 * Plain-language reading of the deterministic gateway rejections where the
 * provider chokes on tool-call ids in the request history (observed live:
 * opencode-go 400s after parallel tool calls, then "Missing
 * function_call_output" on the failover model). The recovery is the same
 * either way — retrying advances the router chain, a new chat starts clean —
 * so say that instead of leaving the user with raw provider JSON.
 */
export function explainProviderError(text) {
  const body = String(text || "");
  if (/Missing function_call_output/.test(body)) {
    return "The provider gateway lost track of a tool call in this session's history. Retrying advances to the next model in the chain; a new chat also clears it.";
  }
  if (/\b400\b/.test(body) && /invalid parameters|invalid_request_error|validation_error/.test(body)) {
    return "The provider gateway rejected the whole request as invalid — often the same tool-call history format issue. Retrying advances to the next model; a new chat also clears it.";
  }
  return null;
}

function errorNotices(text) {
  const notices = [{ type: "notice", level: "error", text: String(text || "provider error") }];
  const explanation = explainProviderError(text);
  if (explanation) notices.push({ type: "notice", level: "info", text: explanation });
  return notices;
}

/**
 * Map one pi session event to domain events.
 * @param {object} record
 * @returns {object[]}
 */
export function mapSessionEvent(record) {
  const events = [];
  switch (record.type) {
    case "agent_start":
      events.push({ type: "engine_status", status: "working" }, { type: "turn_started" });
      break;
    case "message_start": {
      if (record.message && record.message.role === "user") {
        events.push({ type: "user_message", text: textOf(record.message.content) });
      } else {
        const selected = modelSelectedEvent(record.message);
        if (selected) events.push(selected);
      }
      break;
    }
    case "message_update": {
      const update = record.assistantMessageEvent || {};
      const index = update.contentIndex ?? 0;
      if (update.type === "text_delta") events.push({ type: "text_delta", index, text: update.delta });
      else if (update.type === "text_end") events.push({ type: "text_end", index, text: update.content });
      else if (update.type === "thinking_delta") events.push({ type: "thinking_delta", index, text: update.delta });
      else if (update.type === "thinking_end") events.push({ type: "thinking_end", index, text: update.content });
      else if (update.type === "error") {
        events.push(...errorNotices(update.error || update.reason || "provider error"));
      }
      break;
    }
    case "tool_execution_start":
      events.push({ type: "tool_start", callId: record.toolCallId, name: record.toolName, args: record.args });
      break;
    case "tool_execution_update":
      events.push({ type: "tool_update", callId: record.toolCallId, output: textOf(record.partialResult) });
      break;
    case "tool_execution_end":
      events.push({
        type: "tool_end",
        callId: record.toolCallId,
        output: textOf(record.result),
        isError: !!record.isError,
        durationMs: record.durationMs ?? null,
      });
      break;
    case "turn_end":
      events.push({ type: "turn_ended" });
      break;
    case "message_end": {
      const message = record.message || {};
      const selected = modelSelectedEvent(message);
      if (selected) events.push(selected);
      if (message.stopReason === "error") {
        events.push(...errorNotices(message.errorMessage || "model error"));
      } else if (message.stopReason === "aborted") {
        events.push({ type: "notice", level: "warning", text: "aborted" });
      }
      break;
    }
    case "agent_end":
      if (record.willRetry) events.push({ type: "notice", level: "warning", text: "retrying after a failed turn" });
      break;
    case "agent_settled":
      events.push({ type: "settled", aborted: !!record.aborted }, { type: "engine_status", status: "idle" });
      break;
    case "queue_update":
      events.push({ type: "queue_update", steering: record.steering || [], followUp: record.followUp || [] });
      break;
    case "auto_retry_start":
      events.push({
        type: "notice",
        level: "warning",
        text: `retry ${record.attempt}/${record.maxAttempts}: ${record.errorMessage || ""}`.trim(),
      });
      break;
    case "auto_retry_end":
      if (!record.success) events.push(...errorNotices(record.finalError || "retry failed"));
      break;
    case "compaction_start":
      events.push({ type: "notice", level: "info", text: `compaction (${record.reason})` });
      break;
    case "compaction_end":
      if (record.errorMessage) events.push({ type: "notice", level: "error", text: record.errorMessage });
      break;
    case "extension_error":
      events.push({ type: "notice", level: "error", text: `extension ${record.extensionPath}: ${record.error}` });
      break;
    default:
      break;
  }
  return events;
}

/**
 * Replay a persisted pi conversation as domain events, so the UI rebuilds a
 * resumed session through the same rendering path as a live one.
 * @param {object[]} messages pi AgentMessage values
 * @returns {object[]}
 */
export function mapHistory(messages) {
  const events = [];
  for (const message of messages || []) {
    if (message.role === "user") {
      events.push({ type: "user_message", text: textOf(message.content) });
    } else if (message.role === "assistant") {
      events.push({ type: "turn_started" });
      (message.content || []).forEach((block, index) => {
        if (block.type === "text") {
          events.push({ type: "text_delta", index, text: block.text });
          events.push({ type: "text_end", index, text: block.text });
        } else if (block.type === "thinking") {
          events.push({ type: "thinking_delta", index, text: block.thinking || "" });
          events.push({ type: "thinking_end", index, text: block.thinking || "" });
        } else if (block.type === "toolCall") {
          events.push({ type: "tool_start", callId: block.id, name: block.name, args: block.arguments || {} });
        }
      });
      if (message.stopReason === "error") {
        events.push({ type: "notice", level: "error", text: message.errorMessage || "model error" });
      }
      events.push({ type: "turn_ended" });
    } else if (message.role === "toolResult") {
      events.push({
        type: "tool_end",
        callId: message.toolCallId,
        output: textOf(message.content),
        isError: !!message.isError,
        durationMs: null,
      });
    }
  }
  if (events.length) events.push({ type: "settled", aborted: false });
  return events;
}

export class PiEngine {
  constructor(options = {}) {
    this.opts = {
      name: "pidesk-mini",
      cwd: process.cwd(),
      sessionDir: null,
      sessionFile: null,
      model: "",
      thinking: "",
      bin: "pi",
      binArgs: [],
      args: [],
      env: {},
      requestTimeoutMs: 90_000,
      handshakeTimeoutMs: 90_000,
      restartDelayMs: 500,
      maxRestartDelayMs: 30_000,
      ...options,
    };
    this.listeners = new Set();
    this.child = null;
    this.pending = new Map();
    this.seq = 0;
    this.started = null;
    this.stopped = false;
    this.isStreaming = false;
    this.promptChain = Promise.resolve();
    this.restartTimer = null;
    this.restartAttempt = 0;
    this.stderrTail = [];
    this.selection = { model: null, thinkingLevel: null };
    this.sessionMetaCache = new Map();
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // a broken listener must never take the engine down
      }
    }
  }

  buildArgs() {
    const args = ["--mode", "rpc", "--name", this.opts.name];
    if (this.opts.sessionDir) args.push("--session-dir", this.opts.sessionDir);
    const session = this.opts.sessionFile || (this.opts.sessionDir ? newestSession(this.opts.sessionDir) : null);
    if (session) args.push("--session", session);
    if (this.opts.model) args.push("--model", this.opts.model);
    if (this.opts.thinking) args.push("--thinking", this.opts.thinking);
    if (this.opts.extension) args.push("--extension", this.opts.extension);
    for (const ext of this.opts.extensions || []) args.push("--extension", ext);
    if (this.opts.appendSystemPrompt) args.push("--append-system-prompt", this.opts.appendSystemPrompt);
    args.push(...this.opts.args);
    return args;
  }

  start() {
    if (this.started) return this.started;
    this.stopped = false;
    this.started = this.spawnAndHandshake().catch((err) => {
      this.started = null;
      this.emit({ type: "engine_error", message: err.message });
      this.emit({ type: "engine_status", status: "error" });
      this.scheduleRestart();
      throw err;
    });
    return this.started;
  }

  async spawnAndHandshake() {
    this.spawnChild();
    const state = await this.request("get_state", {}, this.opts.handshakeTimeoutMs);
    this.applyState(state);
    this.restartAttempt = 0;
    this.emit({ type: "engine_status", status: "idle" });
    return state;
  }

  /** Keep the model/thinking selection pi reported, so the UI can show it. */
  applyState(state) {
    if (!state || typeof state !== "object") return;
    if ("model" in state) this.selection.model = state.model || null;
    if ("thinkingLevel" in state) this.selection.thinkingLevel = state.thinkingLevel || null;
    if ("sessionFile" in state) this.selection.sessionFile = state.sessionFile || null;
    if ("sessionId" in state) this.selection.sessionId = state.sessionId || null;
  }

  /** Regular session files on disk, newest first (stat only — no content reads). */
  async scanSessionFiles() {
    const dir = this.opts.sessionDir;
    if (!dir) return [];
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
    } catch {
      return [];
    }
    const entries = [];
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue; // FIFOs/sockets would hang the read forever
        entries.push({ file, mtime: stat.mtimeMs, size: stat.size });
      } catch {
        // vanished between readdir and stat: not ours to mourn
      }
    }
    return entries.sort((a, b) => b.mtime - a.mtime);
  }

  async sessionsFor(entries) {
    const sessions = [];
    for (const { file, mtime, size } of entries) {
      try {
        // Meta is cached by (mtime, size): repeated polls over hundreds of
        // session files stat them instead of streaming every file again.
        const cached = this.sessionMetaCache?.get(file);
        const meta =
          cached && cached.mtime === mtime && cached.size === size ? cached.meta : await this.readSessionMeta(file);
        if (this.sessionMetaCache) this.sessionMetaCache.set(file, { mtime, size, meta });
        sessions.push({ file, id: meta.id, name: meta.name, messages: meta.messages, mtime });
      } catch {
        // an unreadable session file is skipped, never fatal to the list
      }
    }
    return sessions;
  }

  /** Sessions on disk in the session dir, newest first, with display names. Streamed: huge session files never sit whole in memory. */
  async listSessions() {
    return this.sessionsFor(await this.scanSessionFiles());
  }

  /**
   * One page of sessions: newest `limit` files (0 = all) with metadata read
   * only for those — listing 600 sessions must not stream 600 files on
   * every poll. The currently open session is always included when it
   * exists, even if it falls outside the page.
   */
  async listSessionsPage(limit = 0) {
    const entries = await this.scanSessionFiles();
    const n = Number(limit);
    const shown = Number.isFinite(n) && n > 0 ? entries.slice(0, Math.floor(n)) : [...entries];
    const current = this.selection.sessionFile;
    if (current && !shown.some((e) => e.file === current)) {
      const found = entries.find((e) => e.file === current);
      if (found) shown.push(found);
    }
    return { sessions: await this.sessionsFor(shown), total: entries.length };
  }

  async readSessionMeta(file) {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let id = null;
    let displayName = null;
    let messages = 0;
    const consume = (line) => {
      if (!line.trim()) return;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      if (entry.type === "session") id = entry.id || id;
      else if (entry.type === "session_info") displayName = entry.name || displayName;
      else if (entry.type === "message") messages += 1;
    };
    for await (const chunk of fs.createReadStream(file)) {
      buffer += decoder.write(chunk);
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        consume(buffer.slice(0, at).replace(/\r$/, ""));
        buffer = buffer.slice(at + 1);
      }
    }
    consume(buffer);
    return { id, name: displayName, messages };
  }

  async switchSession(file) {
    const dir = this.opts.sessionDir ? path.resolve(this.opts.sessionDir) : null;
    const resolved = path.resolve(String(file || ""));
    if (!resolved.endsWith(".jsonl")) {
      throw new Error(`session file must be a .jsonl session file: ${file}`);
    }
    if (!dir || (resolved !== dir && !resolved.startsWith(`${dir}/`))) {
      throw new Error(`session file is outside the session dir: ${file}`);
    }
    const data = await this.request("switch_session", { sessionPath: resolved }, 120_000);
    const cancelled = !!(data && data.cancelled);
    if (!cancelled) {
      this.isStreaming = false;
      this.applyState(await this.request("get_state"));
    }
    return { cancelled };
  }

  selectionSnapshot() {
    return structuredClone(this.selection);
  }

  async availableModels() {
    const data = await this.request("get_available_models");
    return (data && data.models) || [];
  }

  async availableThinkingLevels() {
    const data = await this.request("get_available_thinking_levels");
    return (data && data.levels) || ["off"];
  }

  async setModel(provider, modelId) {
    await this.request("set_model", { provider, modelId });
    this.applyState(await this.request("get_state"));
    return this.selectionSnapshot();
  }

  async setThinkingLevel(level) {
    await this.request("set_thinking_level", { level });
    this.applyState(await this.request("get_state"));
    return this.selectionSnapshot();
  }

  spawnChild() {
    this.stderrTail = [];
    const reader = createJsonlReader((record, raw) => this.onRecord(record, raw));
    const child = spawn(this.opts.bin, [...this.opts.binArgs, ...this.buildArgs()], {
      cwd: this.opts.cwd,
      env: { ...process.env, ...this.opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.on("data", reader);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });
    child.on("error", (err) => {
      this.emit({ type: "engine_error", message: err.message });
      this.failPending(err); // a spawn failure must reject the handshake now, not at timeout
    });
    child.on("exit", (code, signal) => this.onExit(child, code, signal));
    return child;
  }

  onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this.started = null;
    this.isStreaming = false;
    this.failPending(new Error(`pi exited (code ${code}${signal ? `, ${signal}` : ""})`));
    if (this.stopped) return;
    const tail = this.stderrTail.slice(-3).join(" | ");
    this.emit({
      type: "engine_error",
      message: `pi exited (code ${code}${signal ? `, ${signal}` : ""})${tail ? `: ${tail}` : ""}`,
    });
    this.emit({ type: "engine_status", status: "error" });
    this.scheduleRestart();
  }

  scheduleRestart() {
    if (this.stopped || this.restartTimer) return;
    const delay = Math.min(
      this.opts.restartDelayMs * 2 ** this.restartAttempt,
      this.opts.maxRestartDelayMs,
    );
    this.restartAttempt += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped) return;
      this.start().catch(() => {});
    }, delay);
  }

  onRecord(record, raw) {
    if (!record) return; // a malformed line is pi's problem; stderr carries the reason
    if (record.type === "response") {
      const waiter = this.pending.get(record.id);
      if (!waiter) return;
      this.pending.delete(record.id);
      clearTimeout(waiter.timer);
      if (record.success === false) waiter.reject(new Error(record.error || `${record.command} failed`));
      else waiter.resolve(record.data);
      return;
    }
    if (record.type === "extension_ui_request") {
      this.onExtensionUi(record);
      return;
    }
    if (record.type === "agent_start") this.isStreaming = true;
    if (record.type === "agent_settled") this.isStreaming = false;
    for (const event of mapSessionEvent(record)) this.emit(event);
  }

  onExtensionUi(record) {
    const answer = (payload, label, level = "warning") => {
      this.write({ type: "extension_ui_response", id: record.id, ...payload });
      this.emit({ type: "notice", level, text: `${label}: ${record.title || record.method}` });
    };
    switch (record.method) {
      case "notify":
        this.emit({ type: "notice", level: record.notifyType || "info", text: record.message });
        return;
      case "confirm":
        answer({ confirmed: true }, "auto-approved");
        return;
      case "select":
        answer({ value: (record.options || [])[0] }, "auto-selected");
        return;
      case "input":
        answer({ value: "" }, "auto-answered");
        return;
      case "editor":
        this.write({ type: "extension_ui_response", id: record.id, value: record.prefill || "" });
        return;
      default:
        return; // setWidget / setStatus / setTitle are fire-and-forget
    }
  }

  write(record) {
    const child = this.child;
    if (!child || !child.stdin.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  request(type, payload = {}, timeout = this.opts.requestTimeoutMs) {
    if (!this.child) return Promise.reject(new Error("pi is not running"));
    const id = `r${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${type} timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      if (!this.write({ id, type, ...payload })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("pi stdin is closed"));
      }
    });
  }

  failPending(error) {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  prompt(text) {
    const frame = this.promptChain.then(
      () => this.promptFrame(text),
      () => this.promptFrame(text),
    );
    this.promptChain = frame.then(
      () => undefined,
      () => undefined,
    );
    return frame;
  }

  async promptFrame(text) {
    const payload = { message: text };
    if (this.isStreaming) payload.streamingBehavior = "followUp";
    const data = await this.request("prompt", payload);
    if (data && data.disposition === "started") this.isStreaming = true;
    return data;
  }

  steer(text) {
    return this.request("steer", { message: text });
  }

  async clearQueue() {
    const data = await this.request("clear_queue");
    return {
      steering: (data && data.steering) || [],
      followUp: (data && data.followUp) || [],
    };
  }

  sessionStats() {
    return this.request("get_session_stats");
  }

  compact(customInstructions) {
    const payload = customInstructions ? { customInstructions } : {};
    return this.request("compact", payload, 300_000);
  }

  async newSession() {
    const data = await this.request("new_session", {}, 120_000);
    const cancelled = !!(data && data.cancelled);
    if (!cancelled) {
      this.isStreaming = false;
      this.applyState(await this.request("get_state"));
    }
    return { cancelled };
  }

  abort() {
    return this.request("abort", {}, 120_000);
  }

  async history() {
    const data = await this.request("get_messages");
    return mapHistory((data && data.messages) || []);
  }

  async stop() {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.started = null;
    this.failPending(new Error("engine stopped"));
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        resolve();
      }, 4000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
