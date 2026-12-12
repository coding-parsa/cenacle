import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardStore } from "../src/board/board-store.js";
import { CardScheduler } from "../src/board/scheduler.js";

function tempBoard(onEvent = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-"));
  return new BoardStore({ file: path.join(dir, "board.json"), onEvent });
}

const card = (over = {}) => ({ title: "T", goal: "G", scope: ["a.txt"], tier: "fast", ...over });

function fakeRunner(board, { delayMs = 40 } = {}) {
  const state = { concurrent: 0, max: 0, order: [] };
  return {
    state,
    async runCard(id) {
      state.concurrent += 1;
      state.max = Math.max(state.max, state.concurrent);
      state.order.push(id);
      await board.setStatus(id, "running");
      await new Promise((r) => setTimeout(r, delayMs));
      await board.setStatus(id, "review");
      await board.setStatus(id, "merged");
      state.concurrent -= 1;
      return { status: "merged" };
    },
  };
}

test("runs independent cards in parallel up to the cap", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board);
  const scheduler = new CardScheduler({ board, runner, maxParallel: 2 });
  await Promise.all(ids.map((id) => scheduler.enqueue(id)));
  assert.equal(runner.state.max, 2);
  assert.deepEqual(board.listCards().map((c) => c.status), ["merged", "merged", "merged", "merged"]);
});

test("deps gate execution through nextRunnable, not enqueue order", async () => {
  const board = tempBoard();
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"] }));
  const b = await board.createCard(card({ title: "B", scope: ["b.txt"], deps: [a.id] }));
  const runner = fakeRunner(board, { delayMs: 10 });
  const scheduler = new CardScheduler({ board, runner, maxParallel: 3 });
  await Promise.all([scheduler.enqueue(b.id), scheduler.enqueue(a.id)]);
  assert.deepEqual(runner.state.order, [a.id, b.id]);
});

test("enqueueing the same card twice returns one execution", async () => {
  const board = tempBoard();
  const a = await board.createCard(card());
  const runner = fakeRunner(board, { delayMs: 20 });
  const scheduler = new CardScheduler({ board, runner, maxParallel: 2 });
  const [r1, r2] = await Promise.all([scheduler.enqueue(a.id), scheduler.enqueue(a.id)]);
  assert.equal(r1, r2);
  assert.deepEqual(runner.state.order, [a.id]);
});

test("a card whose dep failed settles as blocked instead of hanging", async () => {
  const board = tempBoard();
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"] }));
  const b = await board.createCard(card({ title: "B", scope: ["b.txt"], deps: [a.id] }));
  const runner = {
    async runCard(id) {
      await board.setStatus(id, "running");
      await board.setStatus(id, "failed", { failReason: "boom" });
      return { status: "failed" };
    },
  };
  const scheduler = new CardScheduler({ board, runner, maxParallel: 2 });
  const [ra, rb] = await Promise.all([scheduler.enqueue(a.id), scheduler.enqueue(b.id)]);
  assert.equal(ra.status, "failed");
  assert.equal(rb.status, "blocked");
});

test("no numeric cap by default: every runnable card runs at once", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board, { delayMs: 60 });
  // No maxParallel: the old hard-coded default of 3 must be gone.
  const scheduler = new CardScheduler({ board, runner, availableBytes: () => 64 * 1024 * 1024 * 1024 });
  await Promise.all(ids.map((id) => scheduler.enqueue(id)));
  assert.equal(runner.state.max, 6);
});

test("runnable queued cards auto-start on pump without explicit enqueue", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board, { delayMs: 10 });
  const scheduler = new CardScheduler({ board, runner, availableBytes: () => 64 * 1024 * 1024 * 1024 });
  scheduler.pump(); // nobody enqueued anything: `queued` alone means ready
  for (let i = 0; i < 100 && board.listCards().some((c) => c.status !== "merged"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(board.listCards().map((c) => c.status), ["merged", "merged", "merged"]);
});

test("memory pressure defers starts until pump re-checks (no stall, no fixed cap)", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board, { delayMs: 50 });
  let available = 200; // bytes, with perWorkerBytes=100 -> capacity 2
  const scheduler = new CardScheduler({ board, runner, perWorkerBytes: 100, availableBytes: () => available });
  scheduler.pump();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runner.state.concurrent, 2);
  available = 10_000; // memory freed up: a later pump admits the rest
  scheduler.pump();
  await Promise.all(ids.map((id) => scheduler.enqueue(id)));
  assert.deepEqual(board.listCards().map((c) => c.status), ["merged", "merged", "merged", "merged"]);
});

// ---- attack pass: edge cases around no-cap/auto-start/memory ----

const settleWithin = (promise, ms = 800) =>
  Promise.race([promise, new Promise((r) => setTimeout(() => r({ status: "__hung__" }), ms))]);

test("attack: enqueue of an unknown card settles failed instead of hanging", async () => {
  const board = tempBoard();
  const scheduler = new CardScheduler({ board, runner: fakeRunner(board) });
  const result = await settleWithin(scheduler.enqueue("nope"));
  assert.equal(result.status, "failed");
});

test("attack: a card whose dep vanished (corrupt board) settles blocked instead of hanging", async () => {
  const board = tempBoard();
  const a = await board.createCard(card({ deps: [] }));
  await board.updateCard(a.id, { deps: ["t999"] }); // only possible via corrupt/hand-edited state
  const scheduler = new CardScheduler({ board, runner: fakeRunner(board) });
  const result = await settleWithin(scheduler.enqueue(a.id));
  assert.equal(result.status, "blocked");
});

test("attack: enqueue after auto-start already finished settles with the terminal status", async () => {
  const board = tempBoard();
  const a = await board.createCard(card());
  const runner = fakeRunner(board, { delayMs: 5 });
  const scheduler = new CardScheduler({ board, runner, availableBytes: () => 1 << 30 });
  scheduler.pump();
  for (let i = 0; i < 100 && board.getCard(a.id).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 5));
  const result = await settleWithin(scheduler.enqueue(a.id));
  assert.equal(result.status, "merged");
  assert.deepEqual(runner.state.order, [a.id]); // exactly one execution, ever
});

test("attack: static memory capacity admits in waves and never exceeds it", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board, { delayMs: 30 });
  const scheduler = new CardScheduler({ board, runner, perWorkerBytes: 100, availableBytes: () => 300 });
  await Promise.all(ids.map((id) => scheduler.enqueue(id)));
  assert.ok(runner.state.max <= 3, `max concurrent ${runner.state.max} exceeded capacity 3`);
  assert.deepEqual(board.listCards().map((c) => c.status), ids.map(() => "merged"));
});

test("attack: a throwing memory probe never blocks admission", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board, { delayMs: 30 });
  const scheduler = new CardScheduler({
    board,
    runner,
    availableBytes: () => {
      throw new Error("probe boom");
    },
  });
  await Promise.all(ids.map((id) => scheduler.enqueue(id)));
  assert.equal(runner.state.max, 5);
});

test("attack: zero reported memory still progresses, serially", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board, { delayMs: 15 });
  const scheduler = new CardScheduler({ board, runner, perWorkerBytes: 100, availableBytes: () => 0 });
  await Promise.all(ids.map((id) => scheduler.enqueue(id)));
  assert.equal(runner.state.max, 1);
  assert.deepEqual(board.listCards().map((c) => c.status), ids.map(() => "merged"));
});

test("attack: pump spam plus duplicate enqueues never double-executes a card", async () => {
  const board = tempBoard();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`] }))).id);
  const runner = fakeRunner(board, { delayMs: 20 });
  const scheduler = new CardScheduler({ board, runner, availableBytes: () => 1 << 30 });
  for (let i = 0; i < 50; i++) scheduler.pump();
  await Promise.all(ids.map((id) => scheduler.enqueue(id)));
  for (let i = 0; i < 50; i++) scheduler.pump();
  assert.deepEqual([...runner.state.order].sort(), [...ids].sort());
});

test("attack: a long dep chain auto-starts strictly in order", async () => {
  const board = tempBoard();
  const ids = [];
  let prev = null;
  for (let i = 0; i < 5; i++) {
    const c = await board.createCard(card({ title: `C${i}`, scope: [`f${i}.txt`], deps: prev ? [prev] : [] }));
    ids.push(c.id);
    prev = c.id;
  }
  const runner = fakeRunner(board, { delayMs: 10 });
  const scheduler = new CardScheduler({ board, runner, availableBytes: () => 1 << 30 });
  scheduler.pump();
  for (let i = 0; i < 200 && board.listCards().some((c) => c.status !== "merged"); i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(runner.state.order, ids);
});

test("attack: same-scope successor auto-starts after its predecessor fails", async () => {
  const board = tempBoard();
  const a = await board.createCard(card({ title: "A", scope: ["src/"] }));
  const b = await board.createCard(card({ title: "B", scope: ["src/x.js"] }));
  const runner = {
    async runCard(id) {
      await board.setStatus(id, "running");
      if (id === a.id) {
        await board.setStatus(id, "failed", { failReason: "boom" });
        return { status: "failed" };
      }
      await board.setStatus(id, "review");
      await board.setStatus(id, "merged");
      return { status: "merged" };
    },
  };
  const scheduler = new CardScheduler({ board, runner, availableBytes: () => 1 << 30 });
  scheduler.pump();
  for (let i = 0; i < 200 && board.getCard(b.id).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(board.getCard(a.id).status, "failed");
  assert.equal(board.getCard(b.id).status, "merged");
});

test("attack: dead-dep settle persists blocked on the board, naming the dep", async () => {
  const board = tempBoard();
  const dep = await board.createCard(card({ title: "Dep", scope: ["d.txt"] }));
  await board.setStatus(dep.id, "blocked", { failReason: "dirty base" });
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"], deps: [dep.id] }));
  const scheduler = new CardScheduler({ board, runner: fakeRunner(board) });
  const result = await settleWithin(scheduler.enqueue(a.id));
  assert.equal(result.status, "blocked");
  for (let i = 0; i < 100 && board.getCard(a.id).status !== "blocked"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(board.getCard(a.id).status, "blocked"); // not queued forever
  assert.match(board.getCard(a.id).failReason || "", new RegExp(`dependency ${dep.id} is blocked`));
});

test("describe reports missing / waiting-deps / blocked / waiting-scope honestly", async () => {
  const board = tempBoard();
  const dep = await board.createCard(card({ title: "Dep", scope: ["d.txt"] }));
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"], deps: [dep.id] }));
  const scheduler = new CardScheduler({ board, runner: fakeRunner(board, { delayMs: 40 }), availableBytes: () => 1 << 30 });
  assert.deepEqual(scheduler.describe("t999"), { state: "missing" });
  const waiting = scheduler.describe(a.id);
  assert.equal(waiting.state, "waiting-deps");
  assert.match(waiting.reason, new RegExp(dep.id));
  await board.setStatus(dep.id, "blocked", { failReason: "nope" });
  const blocked = scheduler.describe(a.id);
  assert.equal(blocked.state, "blocked");
  assert.match(blocked.reason, new RegExp(`dependency ${dep.id} is blocked`));
  const x = await board.createCard(card({ title: "X", scope: ["src/"] }));
  const y = await board.createCard(card({ title: "Y", scope: ["src/y.js"] }));
  const px = scheduler.enqueue(x.id);
  for (let i = 0; i < 100 && scheduler.describe(x.id).state !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(scheduler.describe(x.id).state, "running");
  assert.equal(scheduler.describe(y.id).state, "waiting-scope");
  await px;
  // The pump sweep has by now persisted a as blocked (dead dep) — terminal:
  assert.deepEqual(scheduler.describe(a.id), { state: "terminal", status: "blocked" });
  // Corrupt/hand-edited board only (last: later creates would trip on load):
  const z = await board.createCard(card({ title: "Z", scope: ["z.txt"] }));
  await board.updateCard(z.id, { deps: ["t999"] });
  const vanished = scheduler.describe(z.id);
  assert.equal(vanished.state, "blocked");
  assert.match(vanished.reason, /dependency t999 is missing/);
});

test("attack: pump persists blocked for a dead-dep card nobody enqueued (no zombie queued)", async () => {
  const events = [];
  const board = tempBoard((e) => events.push(e));
  const dep = await board.createCard(card({ title: "Dep", scope: ["d.txt"] }));
  await board.setStatus(dep.id, "blocked", { failReason: "dirty base" });
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"], deps: [dep.id] }));
  const scheduler = new CardScheduler({ board, runner: fakeRunner(board) });
  // never enqueue(a): a director that creates the card but forgets/mis-runs it
  for (let i = 0; i < 30; i++) scheduler.pump();
  for (let i = 0; i < 100 && board.getCard(a.id).status !== "blocked"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(board.getCard(a.id).status, "blocked");
  const persists = events.filter((e) => e.type === "card_status" && e.cardId === a.id && e.to === "blocked");
  assert.equal(persists.length, 1, `pump spam must persist exactly once, got ${persists.length}`);
});

test("attack: a transiently failing blocked-persist is retried on the next pump", async () => {
  const board = tempBoard();
  const dep = await board.createCard(card({ title: "Dep", scope: ["d.txt"] }));
  await board.setStatus(dep.id, "blocked", { failReason: "dirty base" });
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"], deps: [dep.id] }));
  const original = board.setStatus.bind(board);
  let failures = 1;
  board.setStatus = async (id, status, fields) => {
    if (status === "blocked" && failures > 0) {
      failures -= 1;
      throw new Error("transient save failure");
    }
    return original(id, status, fields);
  };
  const scheduler = new CardScheduler({ board, runner: fakeRunner(board) });
  scheduler.pump();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(board.getCard(a.id).status, "queued"); // first attempt really failed
  scheduler.pump();
  for (let i = 0; i < 100 && board.getCard(a.id).status !== "blocked"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(board.getCard(a.id).status, "blocked"); // self-healed on retry
});

test("attack: describe reports waiting-memory under memory pressure", async () => {
  const board = tempBoard();
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"] }));
  const b = await board.createCard(card({ title: "B", scope: ["b.txt"] }));
  const scheduler = new CardScheduler({ board, runner: fakeRunner(board, { delayMs: 40 }), perWorkerBytes: 100, availableBytes: () => 0 });
  const pa = scheduler.enqueue(a.id);
  for (let i = 0; i < 100 && scheduler.describe(a.id).state !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
  const d = scheduler.describe(b.id);
  assert.equal(d.state, "waiting-memory");
  assert.match(d.reason, /memory/);
  await pa;
});

test("overlapping scopes are serialized by nextRunnable", async () => {
  const board = tempBoard();
  const a = await board.createCard(card({ title: "A", scope: ["src/"] }));
  const b = await board.createCard(card({ title: "B", scope: ["src/x.js"] }));
  const runner = fakeRunner(board, { delayMs: 20 });
  const scheduler = new CardScheduler({ board, runner, maxParallel: 3 });
  await Promise.all([scheduler.enqueue(a.id), scheduler.enqueue(b.id)]);
  assert.equal(runner.state.max, 1);
});
