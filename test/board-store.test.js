import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardStore, BoardError } from "../src/board/board-store.js";

function tempBoard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-"));
  const file = path.join(dir, "board.json");
  return { store: new BoardStore({ file }), file, dir };
}

const card = (over = {}) => ({
  title: "Do thing",
  goal: "thing done",
  scope: ["src/a.js"],
  deps: [],
  tier: "standard",
  ...over,
});

test("cards get monotonic ids that survive a reload", async () => {
  const { store, file } = tempBoard();
  const a = await store.createCard(card());
  const b = await store.createCard(card({ title: "Second" }));
  assert.equal(a.id, "t1");
  assert.equal(b.id, "t2");
  const reloaded = new BoardStore({ file });
  await reloaded.load();
  const c = await reloaded.createCard(card({ title: "Third" }));
  assert.equal(c.id, "t3");
});

test("unknown deps and dependency cycles are refused", async () => {
  const { store } = tempBoard();
  await assert.rejects(() => store.createCard(card({ deps: ["t99"] })), /unknown dep/);
  const a = await store.createCard(card());
  const b = await store.createCard(card({ deps: [a.id] }));
  await assert.rejects(() => store.createCard(card({ deps: ["t99"] })), /unknown dep/);
  // a cycle cannot be formed through create (deps must already exist),
  // but a hand-edited file with one must be rejected on load
  const { store: s2, file } = tempBoard();
  const x = await s2.createCard(card());
  const y = await s2.createCard(card({ deps: [x.id] }));
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.cards.find((c) => c.id === x.id).deps = [y.id];
  fs.writeFileSync(file, JSON.stringify(raw));
  await assert.rejects(() => s2.load(), /cycle/);
});

test("validation: title, goal, scope and tier are required and known", async () => {
  const { store } = tempBoard();
  await assert.rejects(() => store.createCard(card({ title: " " })), /title/);
  await assert.rejects(() => store.createCard(card({ goal: "" })), /goal/);
  await assert.rejects(() => store.createCard(card({ scope: [] })), /scope/);
  await assert.rejects(() => store.createCard(card({ tier: "mega" })), /tier/);
});

test("illegal status transitions throw; the happy path works", async () => {
  const { store } = tempBoard();
  const c = await store.createCard(card());
  await assert.rejects(() => store.setStatus(c.id, "merged"), /transition/);
  await store.setStatus(c.id, "running");
  await store.setStatus(c.id, "review");
  await store.setStatus(c.id, "merged");
  assert.equal(store.getCard(c.id).status, "merged");
  await assert.rejects(() => store.setStatus(c.id, "running"), /transition/);
});

test("nextRunnable honors deps and scope overlap with running cards", async () => {
  const { store } = tempBoard();
  const a = await store.createCard(card({ scope: ["src/a.js"] }));
  const b = await store.createCard(card({ title: "B", deps: [a.id], scope: ["src/b.js"] }));
  const c = await store.createCard(card({ title: "C", scope: ["src/a.js"] }));
  assert.deepEqual(store.nextRunnable().map((x) => x.id), [a.id, c.id]);
  await store.setStatus(a.id, "running");
  // b still waits on a; c overlaps a's running scope
  assert.deepEqual(store.nextRunnable().map((x) => x.id), []);
  await store.setStatus(a.id, "review");
  await store.setStatus(a.id, "merged");
  assert.deepEqual(store.nextRunnable().map((x) => x.id), [b.id, c.id]);
});

test("a corrupted board file fails loud instead of silently emptying", async () => {
  const { store, file } = tempBoard();
  fs.writeFileSync(file, "{not json");
  await assert.rejects(() => store.load(), (err) => {
    assert.ok(err instanceof BoardError);
    assert.match(err.message, /corrupt|parse/i);
    return true;
  });
});

test("sweepRunning requeues cards orphaned by a server restart (resume, not kill)", async () => {
  const { store, file } = tempBoard();
  const a = await store.createCard(card());
  const b = await store.createCard(card({ title: "B" }));
  await store.setStatus(a.id, "running");
  const reloaded = new BoardStore({ file });
  await reloaded.load();
  const swept = await reloaded.sweepRunning("server restarted");
  assert.deepEqual(swept, [a.id]);
  const resumed = reloaded.getCard(a.id);
  assert.equal(resumed.status, "queued");
  assert.equal(resumed.resumes, 1);
  assert.equal(resumed.failReason, "");
  assert.equal(reloaded.getCard(b.id).status, "queued");
  assert.equal(reloaded.getCard(b.id).resumes, undefined);
});

test("sweepRunning blocks a card interrupted too many times (restart-loop guard)", async () => {
  const { store } = tempBoard();
  const a = await store.createCard(card());
  for (let i = 0; i < 3; i++) {
    await store.setStatus(a.id, "running");
    await store.sweepRunning("server restarted");
    assert.equal(store.getCard(a.id).status, "queued");
  }
  await store.setStatus(a.id, "running");
  await store.sweepRunning("server restarted");
  const blocked = store.getCard(a.id);
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.failReason, /interrupted|restart/i);
});

test("attack: sweepRunning also requeues a card stranded in review (kill between review and merged)", async () => {
  const { store } = tempBoard();
  const a = await store.createCard(card());
  await store.setStatus(a.id, "running");
  await store.setStatus(a.id, "review");
  const swept = await store.sweepRunning("server restarted");
  assert.deepEqual(swept, [a.id]);
  assert.equal(store.getCard(a.id).status, "queued");
  assert.equal(store.getCard(a.id).resumes, 1);
});

test("attack: sweepRunning is idempotent — a second sweep does not burn resumes", async () => {
  const { store } = tempBoard();
  const a = await store.createCard(card());
  await store.setStatus(a.id, "running");
  await store.sweepRunning("server restarted");
  await store.sweepRunning("server restarted");
  assert.equal(store.getCard(a.id).status, "queued");
  assert.equal(store.getCard(a.id).resumes, 1);
});

test("duplicate deps are deduped at creation", async () => {
  const { store } = tempBoard();
  const a = await store.createCard(card());
  const b = await store.createCard(card({ deps: [a.id, a.id] }));
  assert.deepEqual(b.deps, [a.id]);
});

test("absolute or parent-escaping scope paths are refused", async () => {
  const { store } = tempBoard();
  await assert.rejects(() => store.createCard(card({ scope: ["/etc/passwd"] })), /scope/);
  await assert.rejects(() => store.createCard(card({ scope: ["../outside.txt"] })), /scope/);
  await assert.rejects(() => store.createCard(card({ scope: ["a/../../b"] })), /scope/);
  const ok = await store.createCard(card({ scope: ["src/", "a.txt"] }));
  assert.equal(ok.status, "queued");
});

test("acceptance criteria and a verify command ride on the card", async () => {
  const { store } = tempBoard();
  const c = await store.createCard(card({
    acceptance: ["hello.txt exists", "contains exactly: hi"],
    verifyCommand: ["node", "-e", "process.exit(0)"],
  }));
  assert.deepEqual(c.acceptance, ["hello.txt exists", "contains exactly: hi"]);
  assert.deepEqual(c.verifyCommand, ["node", "-e", "process.exit(0)"]);
  const plain = await store.createCard(card({ title: "Plain" }));
  assert.deepEqual(plain.acceptance, []);
  assert.equal(plain.verifyCommand, null);
});

test("20 concurrent creates still get unique sequential ids", async () => {
  const { store } = tempBoard();
  const created = await Promise.all(
    Array.from({ length: 20 }, (_, i) => store.createCard(card({ title: `C${i}` }))),
  );
  const ids = created.map((c) => c.id);
  assert.equal(new Set(ids).size, 20);
  assert.deepEqual([...ids].sort(), Array.from({ length: 20 }, (_, i) => `t${i + 1}`).sort());
});

test("a board path that is a directory fails as BoardError, not a raw fs error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-dir-"));
  const store = new BoardStore({ file: dir });
  await assert.rejects(() => store.load(), (err) => err instanceof BoardError);
});

test("reset clears all cards and persists the empty board", async () => {
  const { store, file } = tempBoard();
  await store.createCard(card());
  await store.reset();
  assert.deepEqual(store.listCards(), []);
  const reloaded = new BoardStore({ file });
  await reloaded.load();
  assert.deepEqual(reloaded.listCards(), []);
});

test("a card can be bound to a bot and the binding persists", async () => {
  const { store } = tempBoard();
  const c = await store.createCard(card({ botId: "b2" }));
  assert.equal(c.botId, "b2");
  const plain = await store.createCard(card({ title: "Plain" }));
  assert.equal(plain.botId, null);
});

test("a save failure (read-only dir) surfaces as BoardError, not a raw fs error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-ro-"));
  const store = new BoardStore({ file: path.join(dir, "board.json") });
  fs.chmodSync(dir, 0o555);
  try {
    await assert.rejects(() => store.createCard(card()), (err) => err instanceof BoardError);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test("two store instances on one file do not lose each other's cards", async () => {
  const { file } = tempBoard();
  const a = new BoardStore({ file });
  const b = new BoardStore({ file });
  await a.createCard(card({ title: "From A" }));
  await b.createCard(card({ title: "From B" }));
  await a.createCard(card({ title: "From A2" }));
  const final = new BoardStore({ file });
  await final.load();
  const titles = final.listCards().map((c) => c.title).sort();
  assert.deepEqual(titles, ["From A", "From A2", "From B"]);
  assert.equal(new Set(final.listCards().map((c) => c.id)).size, 3);
});

test("malformed field types are refused, not coerced silently", async () => {
  const { store } = tempBoard();
  await assert.rejects(() => store.createCard(card({ scope: "a.txt" })), /scope/);
  await assert.rejects(() => store.createCard(card({ verifyCommand: "npm test" })), /verifyCommand/);
  await assert.rejects(() => store.createCard(card({ maxTokens: "100" })), /maxTokens/);
  await assert.rejects(() => store.createCard(card({ deps: "t1" })), /unknown dep/);
});

test("an update racing a reset in the same process fails instead of resurrecting cards", async () => {
  const { store, file } = tempBoard();
  const a = await store.createCard(card());
  const pending = store.updateCard(a.id, { activity: { turns: 9, tools: 0, sessions: 1, lastAt: 1 } });
  const resetting = store.reset();
  await resetting;
  await assert.rejects(pending, /not found/);
  assert.deepEqual(store.listCards(), []);
  const reloaded = new BoardStore({ file });
  await reloaded.load();
  assert.deepEqual(reloaded.listCards(), []); // the racing save never lands
});

test("a create input cannot preset the model trail or activity summary", async () => {
  const { store } = tempBoard();
  const c = await store.createCard(card({ models: ["fake/model"], activity: { turns: 99 } }));
  assert.deepEqual(c.models, []);
  assert.equal(c.activity, null);
});

test("unknown card ids throw", async () => {
  const { store } = tempBoard();
  assert.throws(() => store.getCard("t404"), /not found/);
  await assert.rejects(() => store.setStatus("t404", "running"), /not found/);
});
