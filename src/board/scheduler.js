// CardScheduler: turns the board's runnable set (deps merged, no scope
// overlap with anything running) into parallel runner executions. There is
// NO default numeric cap — parallelism is bounded per card by its deps and
// scope, plus a memory admission check (available RAM / per-worker
// estimate) so a burst of cards cannot OOM the host. An operator may still
// set an explicit maxParallel/CENACLE_PARALLEL. Runnable queued cards
// auto-start on pump (creation, completion, or the periodic tick in main);
// enqueue() stays as an idempotent explicit trigger that joins the same
// execution and resolves with its result.

import fs from "node:fs";
import os from "node:os";
import { scopesOverlap } from "./board-store.js";

const DEFAULT_PER_WORKER_BYTES = 256 * 1024 * 1024; // a pi worker is ~115 MiB RSS; carry headroom

function defaultAvailableBytes() {
  try {
    const match = fs.readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s*(\d+)\s*kB/m);
    if (match) return Number(match[1]) * 1024;
  } catch {
    // non-Linux or unreadable: fall through to os.freemem()
  }
  return os.freemem();
}

export class CardScheduler {
  constructor({ board, runner, maxParallel, perWorkerBytes = DEFAULT_PER_WORKER_BYTES, availableBytes, onEvent = null } = {}) {
    this.board = board;
    this.runner = runner;
    this.maxParallel = Number.isFinite(maxParallel) && maxParallel > 0 ? Math.floor(maxParallel) : Infinity;
    this.perWorkerBytes = perWorkerBytes > 0 ? perWorkerBytes : DEFAULT_PER_WORKER_BYTES;
    this.availableBytes = typeof availableBytes === "function" ? availableBytes : defaultAvailableBytes;
    this.desired = new Set(); // card ids the caller asked to run
    this.running = new Map(); // card id -> card snapshot currently executing
    this.pending = new Map(); // id -> { promise, settle }
    this.onEvent = onEvent; // audit tap (observability only)
    this.deferReasons = new Map(); // card id -> last defer reason already recorded
  }

  #audit(event) {
    try {
      this.onEvent?.(event);
    } catch {
      // a broken audit tap must never break scheduling
    }
  }

  get activeCount() {
    return this.running.size;
  }

  /** Admission: explicit cap if configured, else dynamic from free memory.
   *  Always allows one runner so memory pressure can never stall progress,
   *  and a broken memory probe never blocks (treated as unlimited). */
  canAdmit() {
    if (this.running.size === 0) return true;
    if (Number.isFinite(this.maxParallel)) return this.running.size < this.maxParallel;
    let available;
    try {
      available = Number(this.availableBytes());
    } catch {
      return true;
    }
    if (!Number.isFinite(available)) return true; // garbage probe: never block on it
    // available <= 0 is a real reading (memory exhausted): capacity 1, the
    // progress guarantee above keeps one worker moving, serially.
    const capacity = Math.max(1, Math.floor(available / this.perWorkerBytes));
    return this.running.size < capacity;
  }

  overlapsRunning(card) {
    for (const other of this.running.values()) {
      if (scopesOverlap(card.scope || [], other.scope || [])) return true;
    }
    return false;
  }

  enqueue(id) {
    this.desired.add(id);
    let entry = this.pending.get(id);
    if (!entry) {
      let settle;
      const promise = new Promise((resolve) => {
        settle = resolve;
      });
      entry = { promise, settle };
      this.pending.set(id, entry);
    }
    this.pump();
    return entry.promise;
  }

  pump() {
    // Settle desired cards whose deps can never be satisfied (failed or
    // blocked): they must not hang forever waiting to become runnable.
    let settledAny = true;
    while (settledAny) {
      settledAny = false;
      for (const id of [...this.desired]) {
        if (this.running.has(id)) continue;
        let card;
        try {
          card = this.board.getCard(id);
        } catch {
          const entry = this.pending.get(id);
          this.pending.delete(id);
          this.desired.delete(id);
          this.deferReasons.delete(id);
          this.#audit({ actor: "scheduler", type: "card_settled", cardId: id, botId: null, status: "failed", reason: "card not found" });
          if (entry) entry.settle({ status: "failed", reason: "card not found" });
          settledAny = true;
          continue;
        }
        // Already terminal (auto-started and finished before enqueue was
        // called): settle immediately instead of hanging the caller.
        if (card.status === "merged" || card.status === "failed" || card.status === "blocked") {
          const entry = this.pending.get(id);
          this.pending.delete(id);
          this.desired.delete(id);
          this.deferReasons.delete(id);
          this.#audit({ actor: "scheduler", type: "card_settled", cardId: id, botId: card.botId || null, status: card.status, reason: card.failReason || null });
          if (entry) entry.settle({ status: card.status });
          settledAny = true;
          continue;
        }
        const byId = new Map(this.board.listCards().map((c) => [c.id, c]));
        const dead = (card.deps || []).some((dep) => {
          const s = byId.get(dep)?.status;
          return s === undefined || s === "failed" || s === "blocked"; // vanished dep (corrupt board) is dead too
        });
        if (dead) {
          const entry = this.pending.get(id);
          this.pending.delete(id);
          this.desired.delete(id);
          this.deferReasons.delete(id);
          this.#audit({ actor: "scheduler", type: "card_settled", cardId: id, botId: card.botId || null, status: "blocked", reason: "deps unmet" });
          if (entry) entry.settle({ status: "blocked", reason: "deps unmet" });
          settledAny = true;
        }
      }
    }
    while (this.canAdmit()) {
      const next = this.board
        .nextRunnable()
        .find((c) => !this.running.has(c.id) && !this.overlapsRunning(c));
      if (!next) break;
      const id = next.id;
      this.running.set(id, next);
      this.deferReasons.delete(id);
      this.#audit({ actor: "scheduler", type: "card_started", cardId: id, botId: next.botId || null, tier: next.tier || null });
      (async () => {
        let result;
        try {
          result = await this.runner.runCard(id);
        } catch (err) {
          result = { status: "failed", reason: err.message };
        } finally {
          const entry = this.pending.get(id);
          this.pending.delete(id);
          this.desired.delete(id);
          this.running.delete(id);
          this.#audit({ actor: "scheduler", type: "card_settled", cardId: id, botId: next.botId || null, status: result.status, reason: result.reason || null });
          if (entry) entry.settle(result);
          this.pump();
        }
      })();
    }
    this.#noteDeferrals();
  }

  /** Record WHY a desired card is waiting — once per defer episode (the
   *  reason changing or the card starting re-arms it), never per pump. */
  #noteDeferrals() {
    for (const id of this.desired) {
      if (this.running.has(id)) continue;
      let card;
      try {
        card = this.board.getCard(id);
      } catch {
        continue;
      }
      if (card.status !== "queued") continue;
      const byId = new Map(this.board.listCards().map((c) => [c.id, c]));
      let reason = null;
      if ((card.deps || []).some((dep) => byId.get(dep)?.status !== "merged")) reason = "deps";
      else if (this.overlapsRunning(card)) reason = "scope";
      else if (!this.canAdmit()) reason = "memory";
      if (!reason) {
        this.deferReasons.delete(id);
        continue;
      }
      if (this.deferReasons.get(id) === reason) continue;
      this.deferReasons.set(id, reason);
      this.#audit({ actor: "scheduler", type: "card_deferred", cardId: id, botId: card.botId || null, reason });
    }
  }
}
