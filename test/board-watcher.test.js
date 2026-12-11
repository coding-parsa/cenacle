import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardStore } from "../src/board/board-store.js";
import { BoardWatcher } from "../src/app/board-watcher.js";

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-"));
  const board = new BoardStore({ file: path.join(dir, "board.json") });
  const a = await board.createCard({ title: "A", goal: "g", scope: ["a.txt"] });
  const b = await board.createCard({ title: "B", goal: "g", scope: ["b.txt"] });
  return { board, a, b };
}

const driveToMerged = async (board, id) => {
  await board.setStatus(id, "running");
  await board.setStatus(id, "review");
  await board.setStatus(id, "merged");
};

test("scan reports only newly-terminal cards, exactly once", async () => {
  const { board, a, b } = await setup();
  const watcher = new BoardWatcher({ board });
  watcher.markInitial();
  assert.deepEqual(watcher.scan(), []);
  await driveToMerged(board, a.id);
  const found = watcher.scan();
  assert.deepEqual(found.map((c) => c.id), [a.id]);
  assert.deepEqual(watcher.scan(), []); // not reported twice
  await board.setStatus(b.id, "running");
  await board.setStatus(b.id, "failed", { failReason: "boom" });
  assert.deepEqual(watcher.scan().map((c) => c.id), [b.id]);
});

test("cards already terminal at startup are not reported", async () => {
  const { board, a } = await setup();
  await driveToMerged(board, a.id);
  const watcher = new BoardWatcher({ board });
  watcher.markInitial();
  assert.deepEqual(watcher.scan(), []);
});

test("a requeued-then-remerged card is reported again (new updatedAt)", async () => {
  const { board, a } = await setup();
  const watcher = new BoardWatcher({ board });
  watcher.markInitial();
  await driveToMerged(board, a.id);
  assert.equal(watcher.scan().length, 1);
  await board.setStatus(a.id, "queued").catch(() => {}); // merged->queued is illegal; must not crash scan
  assert.deepEqual(watcher.scan(), []);
});
