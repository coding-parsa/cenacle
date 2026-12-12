// AuditLog: the harness-wide, append-only record. Every meaningful action
// (card lifecycle, scheduler decisions, worker/red-team/merge outcomes,
// chat prompts, bot messages, wakes) lands here as one JSON line per
// event so it can be re-inspected after restarts and compacts — by the
// user on demand (GET /api/audit, the sidebar drawer) and by agents
// themselves (audit_recent/audit_search tools). This is observability
// only: no scheduling/merge/budget decision reads it, and a failed write
// must never break the action being recorded (see `dropped`).

import fs from "node:fs";
import path from "node:path";

const SECRET_KEY = /password|passwd|secret|token|api[-_]?key|authorization|credential|cookie/i;
const MAX_LINE_BYTES = 512 * 1024;

function sanitize(value, depth, seen, maxString) {
  if (typeof value === "string") {
    return value.length > maxString
      ? `${value.slice(0, maxString)}…[truncated ${value.length - maxString} chars]`
      : value;
  }
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (depth <= 0 || typeof value !== "object") return undefined;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = value.slice(0, 50).map((v) => sanitize(v, depth - 1, seen, maxString) ?? null);
      if (value.length > 50) out.push({ truncatedItems: value.length - 50 });
      return out;
    }
    const out = {};
    for (const [key, val] of Object.entries(value).slice(0, 50)) {
      if (SECRET_KEY.test(key)) {
        out[key] = "[redacted]";
      } else {
        const clean = sanitize(val, depth - 1, seen, maxString);
        if (clean !== undefined) out[key] = clean;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export class AuditLog {
  constructor({
    dir,
    maxBytes = 10 * 1024 * 1024,
    maxFiles = 5,
    maxString = 1000,
    maxScanBytes = 8 * 1024 * 1024,
    now = Date.now,
  } = {}) {
    if (!dir) throw new Error("AuditLog requires a dir");
    this.dir = dir;
    this.maxBytes = maxBytes > 0 ? maxBytes : 10 * 1024 * 1024;
    this.maxFiles = Math.max(1, Math.floor(maxFiles) || 5);
    this.maxString = maxString > 0 ? maxString : 1000;
    this.maxScanBytes = maxScanBytes > 0 ? maxScanBytes : 8 * 1024 * 1024;
    this.now = now;
    this.seq = 0;
    this.dropped = 0;
    this.chain = Promise.resolve();
    this.sizeKnown = false;
    this.size = 0;
    this.warned = false;
  }

  fileFor(gen) {
    return path.join(this.dir, gen === 0 ? "audit.jsonl" : `audit.${gen}.jsonl`);
  }

  #fail(err) {
    this.dropped += 1;
    if (!this.warned) {
      this.warned = true;
      console.error(`audit log unavailable, events dropped: ${err?.message || err}`);
    }
  }

  async #initSize() {
    if (this.sizeKnown) return;
    this.sizeKnown = true;
    try {
      this.size = fs.statSync(this.fileFor(0)).size;
    } catch {
      this.size = 0;
    }
  }

  async #rotate() {
    if (this.maxFiles <= 1) {
      await fs.promises.rm(this.fileFor(0), { force: true });
    } else {
      await fs.promises.rm(this.fileFor(this.maxFiles - 1), { force: true });
      for (let gen = this.maxFiles - 2; gen >= 1; gen--) {
        await fs.promises.rename(this.fileFor(gen), this.fileFor(gen + 1)).catch(() => {});
      }
      await fs.promises.rename(this.fileFor(0), this.fileFor(1)).catch(() => {});
    }
    this.size = 0;
  }

  /**
   * Append one event. Resolves when written (or dropped) — never rejects:
   * the caller is mid-action and logging must not break it. Call order is
   * file order, so bursts of concurrent records stay sequential.
   */
  record(event) {
    const run = async () => {
      try {
        if (!event || typeof event !== "object" || typeof event.type !== "string" || !event.type) {
          this.dropped += 1;
          return;
        }
        const ts = Number.isFinite(event.ts) ? event.ts : this.now();
        const clean = sanitize(event, 5, new Set(), this.maxString) || {};
        const enriched = {
          id: `${ts}-${++this.seq}`,
          ts,
          actor: typeof clean.actor === "string" && clean.actor ? clean.actor : "system",
          type: clean.type,
          ...clean,
        };
        let line = JSON.stringify(enriched);
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
          line = JSON.stringify({
            id: enriched.id,
            ts,
            actor: enriched.actor,
            type: "audit_oversized",
            ofType: enriched.type,
            keys: Object.keys(enriched).slice(0, 20),
          });
        }
        await fs.promises.mkdir(this.dir, { recursive: true });
        await this.#initSize();
        const bytes = Buffer.byteLength(line) + 1;
        if (this.size > 0 && this.size + bytes > this.maxBytes) await this.#rotate();
        await fs.promises.appendFile(this.fileFor(0), `${line}\n`, "utf8");
        this.size += bytes;
      } catch (err) {
        this.#fail(err);
      }
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  /** Newest events first, optionally filtered. Bounds the scan so a huge
   *  log can never make a read hang; torn/corrupt lines are skipped. */
  async read({ limit = 50, actor = null, type = null, cardId = null, botId = null, q = null, since = null } = {}) {
    const max = Math.max(1, Math.floor(Number(limit)) || 50);
    const sinceMs = since == null ? null : Number.isFinite(Number(since)) ? Number(since) : Date.parse(since);
    const needle = q ? String(q).toLowerCase() : null;
    const events = [];
    let scanned = 0;
    let scannedLines = 0;
    let truncated = false;
    try {
      for (let gen = 0; gen < this.maxFiles && events.length < max; gen++) {
        let text;
        try {
          text = await fs.promises.readFile(this.fileFor(gen), "utf8");
        } catch {
          continue; // generation absent (normal until first rotation)
        }
        const lines = text.split("\n");
        for (let i = lines.length - 1; i >= 0 && events.length < max; i--) {
          const raw = lines[i];
          if (!raw) continue;
          scanned += Buffer.byteLength(raw) + 1;
          scannedLines += 1;
          // The newest line is always read, even if it alone busts the
          // budget — it is the event the caller most likely wants.
          if (scannedLines > 1 && scanned > this.maxScanBytes) {
            truncated = true;
            break;
          }
          let event;
          try {
            event = JSON.parse(raw);
          } catch {
            continue; // torn/corrupt line: skip, never throw
          }
          if (sinceMs != null && !(event.ts >= sinceMs)) continue;
          if (actor && event.actor !== actor) continue;
          if (type && event.type !== type) continue;
          if (cardId && event.cardId !== cardId) continue;
          if (botId && event.botId !== botId) continue;
          if (needle && !JSON.stringify(event).toLowerCase().includes(needle)) continue;
          events.push(event);
        }
        if (truncated) break;
      }
    } catch {
      return { events, scannedTruncated: truncated };
    }
    return { events, scannedTruncated: truncated };
  }
}
