// CardScheduler: turns enqueued card ids into bounded-parallel runner
// executions, always picking from the board's runnable set (deps merged,
// no scope overlap with anything running). Enqueue is idempotent: asking
// for the same card twice joins the same execution.

import { scopesOverlap } from "./board-store.js";

export class CardScheduler {
  constructor({ board, runner, maxParallel = 3 }) {
    this.board = board;
    this.runner = runner;
    this.maxParallel = Math.max(1, maxParallel);
    this.desired = new Set(); // card ids the caller asked to run
    this.running = new Map(); // card id -> card snapshot currently executing
    this.pending = new Map(); // id -> { promise, settle }
  }

  get activeCount() {
    return this.running.size;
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
          continue;
        }
        const byId = new Map(this.board.listCards().map((c) => [c.id, c]));
        const dead = (card.deps || []).some((dep) => {
          const s = byId.get(dep)?.status;
          return s === "failed" || s === "blocked";
        });
        if (dead) {
          const entry = this.pending.get(id);
          this.pending.delete(id);
          this.desired.delete(id);
          if (entry) entry.settle({ status: "blocked", reason: "deps unmet" });
          settledAny = true;
        }
      }
    }
    while (this.running.size < this.maxParallel) {
      const next = this.board
        .nextRunnable()
        .find((c) => this.desired.has(c.id) && !this.running.has(c.id) && !this.overlapsRunning(c));
      if (!next) return;
      const id = next.id;
      this.running.set(id, next);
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
          if (entry) entry.settle(result);
          this.pump();
        }
      })();
    }
  }
}
