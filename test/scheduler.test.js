import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardStore } from "../src/board/board-store.js";
import { CardScheduler } from "../src/board/scheduler.js";

function tempBoard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-"));
  return new BoardStore({ file: path.join(dir, "board.json") });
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

test("overlapping scopes are serialized by nextRunnable", async () => {
  const board = tempBoard();
  const a = await board.createCard(card({ title: "A", scope: ["src/"] }));
  const b = await board.createCard(card({ title: "B", scope: ["src/x.js"] }));
  const runner = fakeRunner(board, { delayMs: 20 });
  const scheduler = new CardScheduler({ board, runner, maxParallel: 3 });
  await Promise.all([scheduler.enqueue(a.id), scheduler.enqueue(b.id)]);
  assert.equal(runner.state.max, 1);
});
