// CardScheduler: turns enqueued card ids into bounded-parallel runner
// executions, always picking from the board's runnable set (deps merged,
// no scope overlap with anything running). Enqueue is idempotent: asking
// for the same card twice joins the same execution.

export class CardScheduler {
  constructor({ board, runner, maxParallel = 3 }) {
    this.board = board;
    this.runner = runner;
    this.maxParallel = Math.max(1, maxParallel);
    this.desired = new Set(); // card ids the caller asked to run
    this.running = new Set(); // card ids currently executing
    this.pending = new Map(); // id -> { promise, settle }
  }

  get activeCount() {
    return this.running.size;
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
    while (this.running.size < this.maxParallel) {
      const next = this.board
        .nextRunnable()
        .find((c) => this.desired.has(c.id) && !this.running.has(c.id));
      if (!next) return;
      const id = next.id;
      this.running.add(id);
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
