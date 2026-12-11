import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardStore } from "../src/board/board-store.js";
import { WorkerRunner } from "../src/board/worker-runner.js";

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "line-a\n");
  fs.writeFileSync(path.join(repo, "b.txt"), "line-b\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  const board = new BoardStore({ file: path.join(dir, "board.json") });
  return { dir, repo, board, workRoot: path.join(dir, "worktrees") };
}

class FakeEngine {
  constructor({ behavior, cwd }) {
    this.behavior = behavior;
    this.cwd = cwd;
    this.listeners = new Set();
    this.stopped = false;
  }
  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(event) {
    for (const fn of this.listeners) fn(event);
  }
  async start() {
    return {};
  }
  async prompt(text) {
    if (this.behavior.onPrompt) await this.behavior.onPrompt(this.cwd, text, this.behavior);
    this.emit({ type: "text_end", index: 0, text: this.behavior.report || "done" });
    if (!this.behavior.neverSettle) this.emit({ type: "settled", aborted: false });
    return { disposition: "started" };
  }
  async stop() {
    this.stopped = true;
  }
}

function runnerFor(ctx, behaviors) {
  // behaviors: {worker: {...}, merger: {...}}
  let calls = 0;
  return new WorkerRunner({
    board: ctx.board,
    repoDir: ctx.repo,
    workRoot: ctx.workRoot,
    testCommand: ["node", "-e", "process.exit(0)"],
    timeoutMs: 5000,
    engineFactory: (opts) => new FakeEngine({ behavior: opts.name.startsWith("merger") ? behaviors.merger : behaviors.worker, cwd: opts.cwd }),
  });
}

const write = (file, content) => (cwd) => fs.writeFileSync(path.join(cwd, file), content);

test("happy path: worker edits in its worktree, runner commits and merges", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Change b", goal: "b changed", scope: ["b.txt"], tier: "fast" });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "worker-b\n"), report: "changed b" } });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(ctx.board.getCard(card.id).status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "worker-b\n");
  assert.equal(git(ctx.repo, ["status", "--porcelain"]), "");
});

test("worker that produces no commits fails the card and merges nothing", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Noop", goal: "do nothing", scope: ["b.txt"] });
  const base = git(ctx.repo, ["rev-parse", "main"]);
  const runner = runnerFor(ctx, { worker: {} });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "failed");
  assert.equal(ctx.board.getCard(card.id).status, "failed");
  assert.match(ctx.board.getCard(card.id).failReason, /no commits/);
  assert.equal(git(ctx.repo, ["rev-parse", "main"]), base);
});

test("worker editing outside its scope is refused at merge time", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Sneaky", goal: "edit b only", scope: ["b.txt"] });
  const base = git(ctx.repo, ["rev-parse", "main"]);
  const runner = runnerFor(ctx, { worker: { onPrompt: write("a.txt", "sneaky\n") } });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "failed");
  assert.match(ctx.board.getCard(card.id).failReason, /scope/);
  assert.equal(git(ctx.repo, ["rev-parse", "main"]), base);
});

test("conflict the merger agent fixes mechanically ends merged", async () => {
  const ctx = fixture();
  const baseSha = git(ctx.repo, ["rev-parse", "main"]);
  const card = await ctx.board.createCard({ title: "Edit a", goal: "a edited", scope: ["a.txt"], baseSha });
  // main moves a.txt after the card (and its base) were recorded
  fs.writeFileSync(path.join(ctx.repo, "a.txt"), "main line\n");
  git(ctx.repo, ["add", "."]);
  git(ctx.repo, ["commit", "-qm", "main moves a"]);
  const runner = runnerFor(ctx, {
    worker: { onPrompt: write("a.txt", "worker line\n") },
    merger: { onPrompt: write("a.txt", "merged line\n") },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "a.txt"), "utf8"), "merged line\n");
});

test("conflict the merger cannot fix escalates a new card and blocks the original", async () => {
  const ctx = fixture();
  const baseSha = git(ctx.repo, ["rev-parse", "main"]);
  const card = await ctx.board.createCard({ title: "Edit a", goal: "a edited", scope: ["a.txt"], baseSha });
  fs.writeFileSync(path.join(ctx.repo, "a.txt"), "main line\n");
  git(ctx.repo, ["add", "."]);
  git(ctx.repo, ["commit", "-qm", "main moves a"]);
  const base = git(ctx.repo, ["rev-parse", "main"]);
  const runner = runnerFor(ctx, {
    worker: { onPrompt: write("a.txt", "worker line\n") },
    merger: { onPrompt: () => {} }, // does nothing: markers remain
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "blocked");
  assert.equal(ctx.board.getCard(card.id).status, "blocked");
  assert.equal(git(ctx.repo, ["rev-parse", "main"]), base);
  const escalations = ctx.board.listCards().filter((c) => c.type === "merge-conflict");
  assert.equal(escalations.length, 1);
  assert.deepEqual(escalations[0].deps, [card.id]);
  assert.deepEqual(escalations[0].scope, ["a.txt"]);
});

test("a card whose deps are not merged refuses to run", async () => {
  const ctx = fixture();
  const a = await ctx.board.createCard({ title: "A", goal: "g", scope: ["a.txt"] });
  const b = await ctx.board.createCard({ title: "B", goal: "g", scope: ["b.txt"], deps: [a.id] });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "x\n") } });
  await assert.rejects(() => runner.runCard(b.id), /deps/);
});

test("a pre-existing task branch (retry after a crash) is reused, not fatal", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Retry", goal: "g", scope: ["b.txt"] });
  git(ctx.repo, ["branch", `task/${card.id}`]);
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "x\n") } });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
});

test("a worker that never settles times out into failed, engine stopped", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Hang", goal: "g", scope: ["b.txt"] });
  let engineRef = null;
  const runner = new WorkerRunner({
    board: ctx.board,
    repoDir: ctx.repo,
    workRoot: ctx.workRoot,
    timeoutMs: 300,
    engineFactory: (opts) => {
      engineRef = new FakeEngine({ behavior: { neverSettle: true }, cwd: opts.cwd });
      return engineRef;
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "failed");
  assert.match(ctx.board.getCard(card.id).failReason, /timed out/);
  assert.equal(engineRef.stopped, true);
});

test("a worker that commits itself (clean tree) still merges", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Selfcommit", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: (cwd) => {
        fs.writeFileSync(path.join(cwd, "b.txt"), "self\n");
        git(cwd, ["add", "."]);
        git(cwd, ["commit", "-qm", "worker did it"]);
      },
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "self\n");
});

test("a repoDir that is not a git repo fails the card instead of throwing out", async () => {
  const ctx = fixture();
  fs.rmSync(path.join(ctx.repo, ".git"), { recursive: true, force: true });
  const card = await ctx.board.createCard({ title: "Doomed", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "x\n") } });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "failed");
  assert.equal(ctx.board.getCard(card.id).status, "failed");
});

test("a leftover registered worktree from a crashed run is reused", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Crashy", goal: "g", scope: ["b.txt"] });
  // simulate the crashed previous attempt: branch + registered worktree exist
  const wt = path.join(ctx.workRoot, card.id);
  fs.mkdirSync(ctx.workRoot, { recursive: true });
  git(ctx.repo, ["worktree", "add", "-b", `task/${card.id}`, wt, "main"]);
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "recovered\n") } });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "recovered\n");
});

test("running a non-queued card throws instead of double-running", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Once", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "x\n") } });
  await runner.runCard(card.id);
  await assert.rejects(() => runner.runCard(card.id), /queued/);
});
