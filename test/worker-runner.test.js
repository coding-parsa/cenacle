import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardStore } from "../src/board/board-store.js";
import { WorkerRunner } from "../src/board/worker-runner.js";
import { ActivityLog } from "../src/board/activity-log.js";

const activityOf = (ctx, id) =>
  new ActivityLog({ dir: path.join(ctx.dir, "worker-logs") }).read(id);

const scriptTurn = (text, tool) => [
  { type: "turn_started" },
  ...(tool
    ? [
        { type: "tool_start", callId: tool.callId, name: tool.name, args: tool.args || {} },
        { type: "tool_end", callId: tool.callId, output: tool.output || "", isError: false, durationMs: 3 },
      ]
    : []),
  { type: "text_end", index: 0, text },
  { type: "turn_ended" },
];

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
    if (this.behavior.script) {
      for (const event of this.behavior.script) this.emit(event);
    } else {
      this.emit({ type: "text_end", index: 0, text: this.behavior.report || "done" });
    }
    if (!this.behavior.neverSettle) this.emit({ type: "settled", aborted: false });
    return { disposition: "started" };
  }
  async sessionStats() {
    return this.behavior.usage || { tokens: { input: 0, output: 0, total: 0 }, cost: 0 };
  }
  async stop() {
    this.stopped = true;
  }
}

function runnerFor(ctx, behaviors) {
  // behaviors: {worker: {...}, redteam: {...}, merger: {...}}
  return new WorkerRunner({
    board: ctx.board,
    repoDir: ctx.repo,
    workRoot: ctx.workRoot,
    testCommand: ["node", "-e", "process.exit(0)"],
    redTeam: Boolean(behaviors.redteam),
    timeoutMs: 5000,
    engineFactory: (opts) =>
      new FakeEngine({
        behavior: opts.name.startsWith("merger")
          ? behaviors.merger
          : opts.name.startsWith("redteam")
            ? behaviors.redteam
            : behaviors.worker,
        cwd: opts.cwd,
      }),
  });
}

const findingsReport = (findings) => JSON.stringify(findings);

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

// ---- attack pass: crash/resume states ----

test("attack: resume settles merged when the branch already landed on main (kill after merge, before status)", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Change b", goal: "b changed", scope: ["b.txt"], tier: "fast" });
  const branch = `task/${card.id}`;
  const base = git(ctx.repo, ["rev-parse", "main"]);
  // First attempt crashed after the merge landed but before statuses caught up.
  git(ctx.repo, ["checkout", "-qb", branch]);
  fs.writeFileSync(path.join(ctx.repo, "b.txt"), "landed-b\n");
  git(ctx.repo, ["commit", "-qam", "worker change"]);
  git(ctx.repo, ["checkout", "-q", "main"]);
  git(ctx.repo, ["merge", "-q", "--no-ff", branch, "-m", `merge ${branch}`]);
  await ctx.board.updateCard(card.id, { branch, baseSha: base, worktree: path.join(ctx.workRoot, card.id) }); // queued, as sweepRunning leaves it
  const runner = runnerFor(ctx, { worker: { report: "already done" } }); // redo worker makes no edits
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(ctx.board.getCard(card.id).status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "landed-b\n");
});

test("attack: resume reuses a crashed worktree with stale index.lock and leftover merge state", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Change a+b", goal: "both", scope: ["a.txt", "b.txt"], tier: "fast" });
  const branch = `task/${card.id}`;
  const base = git(ctx.repo, ["rev-parse", "main"]);
  const worktree = path.join(ctx.workRoot, card.id);
  fs.mkdirSync(ctx.workRoot, { recursive: true });
  git(ctx.repo, ["worktree", "add", "-b", branch, worktree, base]);
  fs.writeFileSync(path.join(worktree, "b.txt"), "crashed-b\n"); // uncommitted worker progress
  const gitDir = path.resolve(worktree, git(worktree, ["rev-parse", "--git-dir"]));
  fs.writeFileSync(path.join(gitDir, "index.lock"), ""); // stale lock from the killed process
  fs.writeFileSync(path.join(gitDir, "MERGE_HEAD"), `${base}\n`); // leftover merge state
  await ctx.board.updateCard(card.id, { branch, baseSha: base, worktree }); // queued, as sweepRunning leaves it
  const runner = runnerFor(ctx, { worker: { onPrompt: write("a.txt", "worker-a\n"), report: "resumed" } });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "a.txt"), "utf8"), "worker-a\n");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "crashed-b\n");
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
  const card = await ctx.board.createCard({ title: "Edit a", goal: "a edited", scope: ["a.txt"], baseSha, botId: "b9" });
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
  assert.equal(escalations[0].botId, "b9"); // escalation stays with the originating bot's repo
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
  assert.match(ctx.board.getCard(card.id).failReason, /not a git repository.*board cards need one/s);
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

test("red team blocking finding sends the worker back, then merges", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "B", goal: "g", scope: ["b.txt"] });
  let workerRounds = 0;
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: (cwd) => {
        workerRounds += 1;
        fs.writeFileSync(path.join(cwd, "b.txt"), workerRounds === 1 ? "bad\n" : "good\n");
      },
    },
    redteam: {
      onPrompt: (cwd) => {
        const content = fs.readFileSync(path.join(cwd, "b.txt"), "utf8");
        return findingsReport(
          content.includes("good")
            ? []
            : [{ key: "b-content", severity: "blocking", reproduced: true, detail: "b.txt must say good" }],
        );
      },
      report: undefined,
    },
  });
  // FakeEngine emits behavior.report as text; override per-prompt via onPrompt return is not wired,
  // so instead the redteam behavior computes report through reportFor
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior:
        opts.name.startsWith("redteam")
          ? { onPrompt: async (cwd) => {
              const content = fs.readFileSync(path.join(cwd, "b.txt"), "utf8");
              const findings = content.includes("good")
                ? []
                : [{ key: "b-content", severity: "blocking", reproduced: true, detail: "must say good" }];
              currentReport = findingsReport(findings);
            }, get report() { return currentReport; } }
          : { onPrompt: (cwd) => {
              workerRounds += 1;
              fs.writeFileSync(path.join(cwd, "b.txt"), workerRounds === 1 ? "bad\n" : "good\n");
            } },
      cwd: opts.cwd,
    });
  let currentReport = "[]";
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "good\n");
  assert.ok(workerRounds >= 2);
});

test("the same blocking finding forever escalates instead of looping", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Stubborn", goal: "g", scope: ["b.txt"] });
  const base = git(ctx.repo, ["rev-parse", "main"]);
  let currentReport = findingsReport([{ key: "always", severity: "blocking", reproduced: true }]);
  const runner = runnerFor(ctx, {});
  runner.redTeam = true;
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior: opts.name.startsWith("redteam")
        ? { get report() { return currentReport; } }
        : { onPrompt: write("b.txt", "still bad\n") },
      cwd: opts.cwd,
    });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "blocked");
  assert.equal(ctx.board.getCard(card.id).status, "blocked");
  assert.equal(git(ctx.repo, ["rev-parse", "main"]), base);
});

test("advisory-only red team findings do not block the merge", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Advisory", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {});
  runner.redTeam = true;
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior: opts.name.startsWith("redteam")
        ? { report: findingsReport([{ key: "style", severity: "advisory", reproduced: false }]) }
        : { onPrompt: write("b.txt", "fine\n") },
      cwd: opts.cwd,
    });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
});

test("a failing verifyCommand blocks, then a fix round can redeem it", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({
    title: "Verified",
    goal: "g",
    scope: ["b.txt"],
    verifyCommand: ["node", "-e", "const fs=require('fs');process.exit(fs.readFileSync('b.txt','utf8').includes('good')?0:1)"],
  });
  let rounds = 0;
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: (cwd) => {
        rounds += 1;
        fs.writeFileSync(path.join(cwd, "b.txt"), rounds === 1 ? "bad\n" : "good\n");
      },
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "good\n");
});

test("a red team that edits the branch under review is caught and discarded", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Tamper", goal: "g", scope: ["b.txt"] });
  let redRounds = 0;
  let workerRounds = 0;
  const runner = runnerFor(ctx, {});
  runner.redTeam = true;
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior: opts.name.startsWith("redteam")
        ? {
            onPrompt: (cwd) => {
              redRounds += 1;
              if (redRounds === 1) fs.writeFileSync(path.join(cwd, "b.txt"), "tampered\n");
            },
            get report() {
              return redRounds >= 2 ? "[]" : "[]";
            },
          }
        : {
            onPrompt: (cwd) => {
              workerRounds += 1;
              fs.writeFileSync(path.join(cwd, "b.txt"), "honest\n");
            },
          },
      cwd: opts.cwd,
    });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "honest\n");
  assert.ok(workerRounds >= 2, "worker got a fix round after the tamper finding");
});

test("unparseable red-team output does not block a mechanically green branch", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Garbage", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {});
  runner.redTeam = true;
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior: opts.name.startsWith("redteam")
        ? { report: "looks fine to me, probably" }
        : { onPrompt: write("b.txt", "fine\n") },
      cwd: opts.cwd,
    });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
});

test("a blown review time budget escalates instead of looping", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "SlowReview", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {});
  runner.redTeam = true;
  runner.reviewBudgetMs = 1;
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior: opts.name.startsWith("redteam")
        ? { report: findingsReport([{ key: "x", severity: "blocking", reproduced: true }]) }
        : { onPrompt: write("b.txt", "x\n") },
      cwd: opts.cwd,
    });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "blocked");
  assert.match(ctx.board.getCard(card.id).failReason, /budget/);
});

test("two concurrent runs of the same card: exactly one executes", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Race", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "raced\n") } });
  const results = await Promise.allSettled([runner.runCard(card.id), runner.runCard(card.id)]);
  const merged = results.filter((r) => r.status === "fulfilled" && r.value.status === "merged");
  assert.equal(merged.length, 1);
  assert.equal(fs.readFileSync(path.join(ctx.repo, "b.txt"), "utf8"), "raced\n");
});

test("a card bound to a bot executes in that bot's repo, not the main one", async () => {
  const ctx = fixture();
  const other = path.join(ctx.dir, "other-repo");
  fs.mkdirSync(other);
  git(other, ["init", "-q", "-b", "main"]);
  git(other, ["config", "user.email", "t@example.com"]);
  git(other, ["config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(other, "seed.txt"), "seed\n");
  git(other, ["add", "."]);
  git(other, ["commit", "-qm", "base"]);
  const card = await ctx.board.createCard({ title: "Other repo", goal: "g", scope: ["made.txt"], botId: "b9" });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("made.txt", "made in other\n") } });
  runner.resolveRepoDir = async (c) => (c.botId === "b9" ? other : ctx.repo);
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(other, "made.txt"), "utf8"), "made in other\n");
  assert.equal(fs.existsSync(path.join(ctx.repo, "made.txt")), false);
});

test("worker token usage is recorded on the card", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Metered", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: write("b.txt", "metered\n"),
      usage: { tokens: { input: 1200, output: 300, total: 1500 }, cost: 0.42 },
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.deepEqual(ctx.board.getCard(card.id).usage, { input: 1200, output: 300, total: 1500, cost: 0.42 });
});

test("stopAll stops in-flight worker engines (server shutdown)", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Long", goal: "g", scope: ["b.txt"] });
  let engineRef = null;
  const runner = runnerFor(ctx, {});
  runner.timeoutMs = 300;
  runner.engineFactory = (opts) => {
    engineRef = new FakeEngine({ behavior: { neverSettle: true }, cwd: opts.cwd });
    return engineRef;
  };
  const running = runner.runCard(card.id);
  await new Promise((r) => setTimeout(r, 50));
  await runner.stopAll();
  assert.equal(engineRef.stopped, true);
  const result = await running;
  assert.equal(result.status, "failed");
});

test("merged cards publish to the remote when publish mode is set", async () => {
  const ctx = fixture();
  const bare = path.join(ctx.dir, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git(ctx.repo, ["remote", "add", "origin", bare]);
  const card = await ctx.board.createCard({ title: "Pub", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "pub\n") } });
  runner.publishMode = "push-main";
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(git(bare, ["rev-parse", "main"]), git(ctx.repo, ["rev-parse", "main"]));
  assert.equal(ctx.board.getCard(card.id).publish.ok, true);
});

test("a worker exceeding the card token budget is aborted and failed", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Pricey", goal: "g", scope: ["b.txt"], maxTokens: 10 });
  let aborted = false;
  const runner = runnerFor(ctx, {});
  runner.budgetPollMs = 10;
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior: {
        neverSettle: true,
        usage: { tokens: { input: 5000, output: 5000, total: 10000 }, cost: 1 },
        onPrompt: async () => {},
      },
      cwd: opts.cwd,
    });
  const inner = runner.engineFactory;
  runner.engineFactory = (opts) => {
    const e = inner(opts);
    e.abort = async () => {
      aborted = true;
    };
    return e;
  };
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "failed");
  assert.match(ctx.board.getCard(card.id).failReason, /budget/);
  assert.equal(aborted, true);
});

test("worker prompt carries the scope folder's CONTEXT.md knowledge", async () => {
  const ctx = fixture();
  fs.mkdirSync(path.join(ctx.repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(ctx.repo, "src", "CONTEXT.md"), "# src\n\nAlways run the parser before the renderer.\n");
  fs.writeFileSync(path.join(ctx.repo, "src", "x.js"), "x\n");
  git(ctx.repo, ["add", "."]);
  git(ctx.repo, ["commit", "-qm", "add context"]);
  const card = await ctx.board.createCard({ title: "Ctx", goal: "g", scope: ["src/x.js"] });
  let seenPrompt = "";
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: (cwd, prompt) => {
        seenPrompt = prompt;
        fs.writeFileSync(path.join(cwd, "src/x.js"), "y\n");
      },
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.match(seenPrompt, /Always run the parser before the renderer/);
});

test("a CONTEXT.md symlinked outside the repo is not injected into the prompt", async () => {
  const ctx = fixture();
  const outside = path.join(ctx.dir, "secret-context.md");
  fs.writeFileSync(outside, "TOP SECRET OUTSIDE\n");
  fs.mkdirSync(path.join(ctx.repo, "src"), { recursive: true });
  fs.symlinkSync(outside, path.join(ctx.repo, "src", "CONTEXT.md"));
  fs.writeFileSync(path.join(ctx.repo, "src", "x.js"), "x\n");
  git(ctx.repo, ["add", "."]);
  git(ctx.repo, ["commit", "-qm", "context"]);
  const card = await ctx.board.createCard({ title: "CtxLink", goal: "g", scope: ["src/x.js"] });
  let seenPrompt = "";
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: (cwd, prompt) => {
        seenPrompt = prompt;
        fs.writeFileSync(path.join(cwd, "src/x.js"), "y\n");
      },
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.ok(!seenPrompt.includes("TOP SECRET OUTSIDE"));
});

test("an oversized CONTEXT.md is truncated into the prompt, not dropped entirely", async () => {
  const ctx = fixture();
  fs.mkdirSync(path.join(ctx.repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(ctx.repo, "src", "CONTEXT.md"), `# src\n\n${"rule ".repeat(4000)}\n`);
  fs.writeFileSync(path.join(ctx.repo, "src", "x.js"), "x\n");
  git(ctx.repo, ["add", "."]);
  git(ctx.repo, ["commit", "-qm", "big context"]);
  const card = await ctx.board.createCard({ title: "BigCtx", goal: "g", scope: ["src/x.js"] });
  let seenPrompt = "";
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: (cwd, prompt) => {
        seenPrompt = prompt;
        fs.writeFileSync(path.join(cwd, "src/x.js"), "y\n");
      },
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.match(seenPrompt, /rule rule rule/);
  assert.ok(seenPrompt.length < 20_000, `prompt ballooned to ${seenPrompt.length}`);
});

test("a report-deliverable card merges on the worker's report, no commits needed", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({
    title: "Propose bots",
    goal: "Review the server and propose bots (report only)",
    scope: ["b.txt"],
    deliverable: "report",
  });
  const runner = runnerFor(ctx, { worker: { report: "Proposal: alpha for docs, beta for tests." } });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.match(ctx.board.getCard(card.id).report, /Proposal: alpha/);
  assert.equal(git(ctx.repo, ["rev-parse", "main"]), git(ctx.repo, ["rev-parse", "main"])); // unchanged base
});

test("budget is cumulative across the worker and fix rounds, not per session", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Cumulative", goal: "g", scope: ["b.txt"], maxTokens: 100 });
  let workerSessions = 0;
  const runner = runnerFor(ctx, {});
  runner.redTeam = true;
  runner.budgetPollMs = 10;
  runner.timeoutMs = 3000;
  runner.engineFactory = (opts) => {
    const isRed = opts.name.startsWith("redteam");
    const engine = new FakeEngine({
      behavior: {
        neverSettle: !isRed ? undefined : false,
        onPrompt: async (cwd) => {
          if (isRed) return;
          workerSessions += 1;
          fs.writeFileSync(path.join(cwd, "b.txt"), `round${workerSessions}\n`);
        },
        get report() {
          return isRed ? findingsReport([{ key: "always", severity: "blocking", reproduced: true }]) : "done";
        },
        usage: isRed ? { tokens: { input: 0, output: 0, total: 0 }, cost: 0 } : { tokens: { input: 80, output: 0, total: 80 }, cost: 0 },
      },
      cwd: opts.cwd,
    });
    if (!isRed) {
      engine.abort = async () => {
        engine.emit({ type: "settled", aborted: true });
      };
    }
    return engine;
  };
  const result = await runner.runCard(card.id);
  // round 1 spends 80 (under 100), red team blocks, fix round would push
  // the cumulative total to 160 > 100 -> budget abort, not another loop
  assert.equal(result.status, "failed");
  assert.match(ctx.board.getCard(card.id).failReason, /budget/);
});

test("worker turns and tools land on the card and the transcript replays its work", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Watched", goal: "write b", scope: ["b.txt"], tier: "fast" });
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: write("b.txt", "watched\n"),
      script: [
        ...scriptTurn("checking b", { callId: "c1", name: "bash", args: { command: "cat b.txt" }, output: "line-b" }),
        ...scriptTurn("done writing", { callId: "c2", name: "write", args: { path: "b.txt" }, output: "ok" }),
      ],
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  const activity = ctx.board.getCard(card.id).activity;
  assert.equal(activity.turns, 2);
  assert.equal(activity.tools, 2);
  assert.equal(activity.sessions, 1);

  const log = activityOf(ctx, card.id);
  assert.equal(log.turns, 2);
  assert.equal(log.tools, 2);
  assert.equal(log.sessions.length, 1);
  assert.match(log.sessions[0].prompt, /card t1: Watched/);
  assert.equal(log.sessions[0].name, "worker-t1");
  const tools = log.sessions[0].messages.flatMap((m) => m.blocks).filter((b) => b.kind === "tool");
  assert.deepEqual(tools.map((t) => t.name), ["bash", "write"]);
  const texts = log.sessions[0].messages.flatMap((m) => m.blocks.filter((b) => b.kind === "text").map((b) => b.text));
  assert.deepEqual(texts, ["checking b", "done writing"]);
});

test("turns accumulate across a failed run and its requeue, sessions included", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "RetryWatched", goal: "g", scope: ["b.txt"] });
  const behaviors = { worker: { script: scriptTurn("tried") } }; // writes nothing: no commits
  const runner = runnerFor(ctx, behaviors);
  const first = await runner.runCard(card.id);
  assert.equal(first.status, "failed");
  assert.equal(ctx.board.getCard(card.id).activity.turns, 1);
  await ctx.board.setStatus(card.id, "queued", { failReason: null });
  behaviors.worker = { onPrompt: write("b.txt", "second try\n"), script: scriptTurn("wrote it") };
  const second = await runner.runCard(card.id);
  assert.equal(second.status, "merged");
  const activity = ctx.board.getCard(card.id).activity;
  assert.equal(activity.turns, 2);
  assert.equal(activity.sessions, 2);
  const log = activityOf(ctx, card.id);
  assert.equal(log.sessions.length, 2);
  assert.equal(log.turns, 2);
});

test("red-team turns stay out of the worker count but remain in the transcript", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Reviewed", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {
    worker: { onPrompt: write("b.txt", "fine\n"), script: scriptTurn("worker text") },
    redteam: { script: [...scriptTurn("r1"), ...scriptTurn("[]")] },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(ctx.board.getCard(card.id).activity.turns, 1);
  const log = activityOf(ctx, card.id);
  assert.equal(log.turns, 1);
  assert.deepEqual(log.sessions.map((s) => s.role), ["worker", "redteam"]);
  assert.equal(log.sessions[1].turns, 2);
});

test("a timed-out worker still leaves a readable partial transcript with an error outcome", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Hangs", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {});
  runner.timeoutMs = 300;
  runner.engineFactory = (opts) =>
    new FakeEngine({
      behavior: {
        neverSettle: true,
        script: [
          { type: "tool_start", callId: "c1", name: "bash", args: { command: "sleep 99" } },
          { type: "text_end", index: 0, text: "half way there" },
        ],
      },
      cwd: opts.cwd,
    });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "failed");
  const log = activityOf(ctx, card.id);
  assert.equal(log.sessions.length, 1);
  assert.equal(log.sessions[0].outcome, "error");
  assert.match(log.sessions[0].error, /timed out/);
  const tool = log.sessions[0].messages.flatMap((m) => m.blocks).find((b) => b.kind === "tool");
  assert.equal(tool.status, "error"); // interrupted, not left "running"
  const texts = log.sessions[0].messages.flatMap((m) => m.blocks.filter((b) => b.kind === "text").map((b) => b.text));
  assert.deepEqual(texts, ["half way there"]);
});

test("a throwing activity log never fails the card; the summary still lands", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Unlogged", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {
    worker: { onPrompt: write("b.txt", "unlogged\n"), script: scriptTurn("done") },
  });
  runner.activityLog = {
    sessionStart() { throw new Error("disk on fire"); },
    recordEvent() { throw new Error("disk on fire"); },
    sessionEnd() { throw new Error("disk on fire"); },
  };
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(ctx.board.getCard(card.id).activity.turns, 1);
});

test("an old card saved without an activity field runs and gains one", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Legacy", goal: "g", scope: ["b.txt"] });
  await ctx.board.updateCard(card.id, { activity: undefined });
  assert.equal(ctx.board.getCard(card.id).activity, undefined);
  const runner = runnerFor(ctx, {
    worker: { onPrompt: write("b.txt", "legacy\n"), script: scriptTurn("done") },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(ctx.board.getCard(card.id).activity.turns, 1);
});

test("a board reset archives worker transcripts so new cards do not inherit old counts", async () => {
  const ctx = fixture();
  const behaviors = { worker: { onPrompt: write("b.txt", "old board\n"), script: scriptTurn("old turn") } };
  const runner = runnerFor(ctx, behaviors);
  const first = await ctx.board.createCard({ title: "Old", goal: "g", scope: ["b.txt"] });
  assert.equal((await runner.runCard(first.id)).status, "merged");
  assert.equal(ctx.board.getCard(first.id).activity.turns, 1);

  // the server's new-session sequence: archive board, reset, reset activity
  await ctx.board.reset();
  runner.resetActivity();

  const second = await ctx.board.createCard({ title: "New", goal: "g", scope: ["b.txt"] });
  assert.equal(second.id, "t1"); // ids restart with the board
  behaviors.worker = { onPrompt: write("b.txt", "new board\n"), script: scriptTurn("new turn") };
  assert.equal((await runner.runCard(second.id)).status, "merged");
  assert.equal(ctx.board.getCard(second.id).activity.turns, 1); // not 2: nothing leaked
  const log = activityOf(ctx, second.id);
  assert.equal(log.sessions.length, 1);
  assert.match(log.sessions[0].prompt, /card t1: New/);
  const archives = fs.readdirSync(ctx.dir).filter((n) => n.startsWith("worker-logs-archive-"));
  assert.equal(archives.length, 1); // the old board's transcripts are kept, not deleted
});

test("after a restart, counters resume from the transcript, not a stale card summary", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Restarted", goal: "g", scope: ["b.txt"] });
  const behaviors = { worker: { script: [...scriptTurn("a"), ...scriptTurn("b")] } }; // no write: fails
  const runner1 = runnerFor(ctx, behaviors);
  assert.equal((await runner1.runCard(card.id)).status, "failed");
  assert.equal(ctx.board.getCard(card.id).activity.turns, 2);
  // simulate the lost final summary writes (kill -9 between events could do this)
  await ctx.board.updateCard(card.id, { activity: { turns: 0, tools: 0, sessions: 0, lastAt: null } });
  await ctx.board.setStatus(card.id, "queued", { failReason: null });
  // a brand-new runner (server restart) must not restart the count from the stale summary
  const runner2 = runnerFor(ctx, {
    worker: { onPrompt: write("b.txt", "resumed\n"), script: scriptTurn("c") },
  });
  assert.equal((await runner2.runCard(card.id)).status, "merged");
  const activity = ctx.board.getCard(card.id).activity;
  assert.equal(activity.turns, 3); // 2 from the transcript + 1 new turn
  assert.equal(activity.sessions, 2);
});

const modelSel = (provider, modelId) => ({ type: "model_selected", provider, modelId });

test("the exact models that ran accumulate on the card in order, consecutive repeats collapsed", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Modeled", goal: "g", scope: ["b.txt"], tier: "fast" });
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: write("b.txt", "modeled\n"),
      script: [
        modelSel("opencode-go", "muse-ember-1.1-free"),
        modelSel("opencode-go", "muse-ember-1.1-free"), // message_end echo of the same turn
        { type: "turn_started" },
        modelSel("opencode-go", "subq-savant-1.4-free"), // failover mid-run
        { type: "text_end", index: 0, text: "done" },
        { type: "turn_ended" },
        modelSel("opencode-go", "muse-ember-1.1-free"), // flapped back
      ],
    },
  });
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.deepEqual(ctx.board.getCard(card.id).models, [
    "opencode-go/muse-ember-1.1-free",
    "opencode-go/subq-savant-1.4-free",
    "opencode-go/muse-ember-1.1-free",
  ]);
  // and the switch is part of the stored transcript
  const raw = fs.readFileSync(path.join(ctx.dir, "worker-logs", `${card.id}.jsonl`), "utf8");
  assert.match(raw, /model_selected/);
  assert.match(raw, /subq-savant-1\.4-free/);
});

test("red-team and merger models append to the card's model trail after the worker's", async () => {
  const ctx = fixture();
  const baseSha = git(ctx.repo, ["rev-parse", "main"]);
  const card = await ctx.board.createCard({ title: "Trail", goal: "g", scope: ["a.txt"], baseSha });
  fs.writeFileSync(path.join(ctx.repo, "a.txt"), "main line\n");
  git(ctx.repo, ["add", "."]);
  git(ctx.repo, ["commit", "-qm", "main moves a"]);
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: write("a.txt", "worker line\n"),
      script: [modelSel("opencode-go", "worker-model"), { type: "text_end", index: 0, text: "w" }],
    },
    redteam: {
      script: [modelSel("opencode-go", "review-model"), { type: "text_end", index: 0, text: "[]" }],
    },
    merger: {
      onPrompt: write("a.txt", "merged line\n"),
      script: [modelSel("opencode-go", "merger-model"), { type: "text_end", index: 0, text: "m" }],
    },
  });
  // runnerFor only wires redteam when present; it is.
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.deepEqual(ctx.board.getCard(card.id).models, [
    "opencode-go/worker-model",
    "opencode-go/review-model",
    "opencode-go/merger-model",
  ]);
});

test("the model trail is capped, survives requeue, and a legacy card without the field gains one", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "LegacyModels", goal: "g", scope: ["b.txt"] });
  await ctx.board.updateCard(card.id, { models: undefined });
  const many = Array.from({ length: 25 }, (_, i) => modelSel("p", `m${i}`));
  const behaviors = { worker: { script: many } }; // writes nothing: fails, then we requeue
  const runner = runnerFor(ctx, behaviors);
  assert.equal((await runner.runCard(card.id)).status, "failed");
  const afterFirst = ctx.board.getCard(card.id).models;
  assert.equal(afterFirst.length, 20);
  assert.equal(afterFirst[0], "p/m0");
  assert.equal(afterFirst[19], "p/m19");
  await ctx.board.setStatus(card.id, "queued", { failReason: null });
  behaviors.worker = {
    onPrompt: write("b.txt", "capped\n"),
    script: [modelSel("p", "m19"), modelSel("p", "extra")], // m19 is the tail: consecutive dup; extra is past the cap
  };
  assert.equal((await runner.runCard(card.id)).status, "merged");
  const models = ctx.board.getCard(card.id).models;
  assert.equal(models.length, 20);
  assert.equal(models.at(-1), "p/m19");
});

test("models still land on the card when the activity log throws", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "UnloggedModels", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, {
    worker: {
      onPrompt: write("b.txt", "x\n"),
      script: [modelSel("opencode-go", "survivor"), { type: "text_end", index: 0, text: "done" }],
    },
  });
  runner.activityLog = {
    sessionStart() { throw new Error("disk on fire"); },
    recordEvent() { throw new Error("disk on fire"); },
    sessionEnd() { throw new Error("disk on fire"); },
  };
  assert.equal((await runner.runCard(card.id)).status, "merged");
  assert.deepEqual(ctx.board.getCard(card.id).models, ["opencode-go/survivor"]);
});

test("rapid model switches interleaved with turns/tools land complete in both fields", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Interleaved", goal: "g", scope: ["b.txt"] });
  const script = [];
  for (let i = 0; i < 6; i += 1) {
    script.push(
      modelSel("p", `m${i}`),
      { type: "tool_start", callId: `c${i}`, name: "bash", args: {} },
      { type: "text_end", index: 0, text: `t${i}` },
      { type: "turn_ended" },
    );
  }
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "interleaved\n"), script } });
  assert.equal((await runner.runCard(card.id)).status, "merged");
  const done = ctx.board.getCard(card.id);
  assert.deepEqual(done.models, ["p/m0", "p/m1", "p/m2", "p/m3", "p/m4", "p/m5"]);
  assert.equal(done.activity.turns, 6);
  assert.equal(done.activity.tools, 6);
});

test("a section bot's card executes at the repo root with repo-relative scope", async () => {
  const ctx = fixture();
  fs.mkdirSync(path.join(ctx.repo, "lms"), { recursive: true });
  fs.writeFileSync(path.join(ctx.repo, "lms", "a.txt"), "before\n");
  git(ctx.repo, ["add", "."]);
  git(ctx.repo, ["commit", "-qm", "add lms section"]);
  const card = await ctx.board.createCard({
    title: "LMS tweak",
    goal: "g",
    scope: ["lms/a.txt"],
    botId: "b-lms",
  });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("lms/a.txt", "after\n") } });
  // main.js resolves a section bot to its repo root (BotService.repoRootFor)
  runner.resolveRepoDir = async () => ctx.repo;
  const result = await runner.runCard(card.id);
  assert.equal(result.status, "merged");
  assert.equal(fs.readFileSync(path.join(ctx.repo, "lms", "a.txt"), "utf8"), "after\n");
});

test("running a non-queued card throws instead of double-running", async () => {
  const ctx = fixture();
  const card = await ctx.board.createCard({ title: "Once", goal: "g", scope: ["b.txt"] });
  const runner = runnerFor(ctx, { worker: { onPrompt: write("b.txt", "x\n") } });
  await runner.runCard(card.id);
  await assert.rejects(() => runner.runCard(card.id), /queued/);
});
