// ActivityLog: an append-only JSONL transcript per card for the agent
// sessions that ran it (worker, red-team fixes, merger). Only boundary
// events are stored (text_end/thinking_end/tool_start/tool_end/turn end) —
// deltas are rebuildable from the *_end contents — so the file stays small
// and a crash can at worst tear the last line, which readers skip.
// Observability only: every write failure degrades to a no-op, never a
// throw into the worker flow.

import fs from "node:fs";
import path from "node:path";
import { ChatSession } from "../core/chat.js";

const TEXT_CAP = 20_000;
const OUTPUT_CAP = 8_000;
const ARG_STRING_CAP = 2_000;
const PROMPT_CAP = 20_000;
export const DEFAULT_MAX_BYTES = 8_000_000;

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const STORED_EVENTS = new Set([
  "turn_started",
  "text_end",
  "thinking_end",
  "tool_start",
  "tool_end",
  "turn_ended",
  "notice",
  "model_selected",
]);

const trunc = (value, cap) => {
  const text = String(value ?? "");
  return text.length > cap ? `${text.slice(0, cap)}…[truncated]` : text;
};

function capArgs(value, depth = 0) {
  if (typeof value === "string") return trunc(value, ARG_STRING_CAP);
  if (Array.isArray(value)) return depth < 4 ? value.map((v) => capArgs(v, depth + 1)) : [];
  if (value && typeof value === "object") {
    if (depth >= 4) return {};
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capArgs(v, depth + 1)]));
  }
  return value ?? null;
}

/** Trim a domain event down to what the transcript needs, hard-capped. */
export function sanitizeEvent(event) {
  if (!event || typeof event.type !== "string") return null;
  if (event.type === "engine_error") {
    return { type: "notice", level: "error", text: trunc(event.message, TEXT_CAP) };
  }
  if (!STORED_EVENTS.has(event.type)) return null;
  const clean = { type: event.type };
  if (event.type === "text_end" || event.type === "thinking_end") {
    clean.index = event.index ?? 0;
    clean.text = trunc(event.text, TEXT_CAP);
  } else if (event.type === "tool_start") {
    clean.callId = String(event.callId ?? "");
    clean.name = String(event.name ?? "tool");
    clean.args = capArgs(event.args ?? {});
  } else if (event.type === "tool_end") {
    clean.callId = String(event.callId ?? "");
    clean.output = trunc(event.output, OUTPUT_CAP);
    clean.isError = !!event.isError;
    clean.durationMs = event.durationMs ?? null;
  } else if (event.type === "notice") {
    clean.level = event.level || "info";
    clean.text = trunc(event.text, TEXT_CAP);
  } else if (event.type === "model_selected") {
    clean.provider = trunc(event.provider, 120);
    clean.modelId = trunc(event.modelId, 160);
  }
  return clean;
}

export class ActivityLog {
  constructor({ dir, now = Date.now, maxBytes = DEFAULT_MAX_BYTES }) {
    this.dir = dir ? path.resolve(dir) : null;
    this.now = now;
    this.maxBytes = maxBytes;
    this.failed = false;
  }

  fileFor(cardId) {
    if (!this.dir || !SAFE_ID.test(String(cardId || ""))) return null;
    return path.join(this.dir, `${cardId}.jsonl`);
  }

  size(file) {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  /** A symlinked dir/file is refused outright: transcripts never read or write through a link planted at the log path. */
  isSymlink(target) {
    try {
      return fs.lstatSync(target).isSymbolicLink();
    } catch {
      return false;
    }
  }

  append(cardId, record) {
    const file = this.fileFor(cardId);
    if (!file) return false;
    try {
      if (this.isSymlink(this.dir) || this.isSymlink(file)) return false;
      const line = `${JSON.stringify(record)}\n`;
      if (this.size(file) + Buffer.byteLength(line) > this.maxBytes) return false;
      fs.mkdirSync(this.dir, { recursive: true });
      if (this.isSymlink(file)) return false; // re-check after mkdir: never write through a link
      fs.appendFileSync(file, line);
      return true;
    } catch (err) {
      if (!this.failed) {
        this.failed = true;
        console.error(`activity log unavailable (${this.dir}): ${err.message} — continuing without transcripts`);
      }
      return false;
    }
  }

  /** Next session index for a card: max seq on disk + 1 (restart-safe). */
  nextSessionSeq(cardId) {
    let max = 0;
    for (const record of this.readRecords(cardId)) {
      if (record.kind === "start" && Number.isInteger(record.session)) max = Math.max(max, record.session);
    }
    return max + 1;
  }

  /** @returns {number|null} session seq, or null when logging is unavailable. */
  sessionStart(cardId, { role = "worker", name = "", prompt = "" } = {}) {
    if (!this.fileFor(cardId)) return null;
    const seq = this.nextSessionSeq(cardId);
    const ok = this.append(cardId, {
      v: 1,
      kind: "start",
      ts: this.now(),
      cardId: String(cardId),
      session: seq,
      role: String(role || "worker"),
      name: String(name || ""),
      prompt: trunc(prompt, PROMPT_CAP),
    });
    return ok ? seq : null;
  }

  /** @returns {boolean} true when the (sanitized) event was stored. */
  recordEvent(cardId, session, event) {
    const clean = sanitizeEvent(event);
    if (!clean) return false;
    return this.append(cardId, {
      v: 1,
      kind: "event",
      ts: this.now(),
      cardId: String(cardId),
      session,
      event: clean,
    });
  }

  sessionEnd(cardId, session, { outcome = "settled", error = "" } = {}) {
    return this.append(cardId, {
      v: 1,
      kind: "end",
      ts: this.now(),
      cardId: String(cardId),
      session,
      outcome: String(outcome || "settled"),
      error: trunc(error, 2000),
    });
  }

  /**
   * Move the whole log dir aside (board reset: card ids restart at t1, so
   * yesterday's transcripts must not merge into today's cards). The archive
   * is kept on disk, never deleted. @returns {boolean} archived-or-absent.
   */
  reset() {
    if (!this.dir || !fs.existsSync(this.dir)) return true;
    try {
      fs.renameSync(this.dir, `${this.dir}-archive-${Date.now()}`);
      return true;
    } catch {
      return false;
    }
  }

  readRecords(cardId) {
    const file = this.fileFor(cardId);
    if (!file || this.isSymlink(this.dir) || this.isSymlink(file)) return [];
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const records = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && typeof record === "object") records.push(record);
      } catch {
        // torn final write after a crash: skip the fragment, keep the rest
      }
    }
    return records;
  }

  /**
   * Replay one card's transcript. Totals count worker sessions only — the
   * red team and merger are visible per-session but are not worker turns.
   */
  read(cardId) {
    const sessions = new Map();
    const ensure = (seq) => {
      if (!sessions.has(seq)) {
        sessions.set(seq, {
          id: seq,
          role: "unknown",
          name: "",
          prompt: "",
          startedAt: null,
          endedAt: null,
          outcome: "open",
          error: "",
          chat: new ChatSession(),
          turns: 0,
        });
      }
      return sessions.get(seq);
    };
    for (const record of this.readRecords(cardId)) {
      const seq = Number.isInteger(record.session) ? record.session : 0;
      const session = ensure(seq);
      if (record.kind === "start") {
        session.role = record.role || "worker";
        session.name = record.name || "";
        session.prompt = record.prompt || "";
        session.startedAt = record.ts ?? null;
      } else if (record.kind === "event" && record.event) {
        if (session.startedAt == null) session.startedAt = record.ts ?? null;
        if (record.event.type === "turn_ended") session.turns += 1;
        session.chat.apply(record.event);
      } else if (record.kind === "end") {
        session.outcome = record.outcome || "settled";
        session.error = record.error || "";
        session.endedAt = record.ts ?? null;
        if (session.outcome === "settled") {
          session.chat.apply({ type: "settled" });
        } else {
          // Interrupted: running tools become errors, never left "running".
          session.chat.apply({ type: "engine_status", status: "error" });
          session.chat.apply({ type: "settled" });
        }
      }
    }
    const out = [...sessions.values()]
      .filter((s) => s.startedAt != null || s.chat.messages.length > 0)
      .sort((a, b) => a.id - b.id)
      .map((s) => {
        const { messages } = s.chat.snapshot();
        const tools = messages.flatMap((m) => m.blocks).filter((b) => b.kind === "tool").length;
        return {
          id: s.id,
          role: s.role,
          name: s.name,
          prompt: s.prompt,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          outcome: s.outcome,
          error: s.error,
          turns: s.turns,
          tools,
          messages,
        };
      });
    const workerSessions = out.filter((s) => s.role === "worker");
    return {
      cardId: String(cardId),
      turns: workerSessions.reduce((n, s) => n + s.turns, 0),
      tools: workerSessions.reduce((n, s) => n + s.tools, 0),
      sessions: out,
    };
  }
}
