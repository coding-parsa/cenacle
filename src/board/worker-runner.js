// WorkerRunner: executes one board card end to end — worktree + branch,
// a worker engine session, a commit of whatever it left behind, then the
// merge train. Conflicts go to a merger agent session (phase B); anything
// it cannot resolve mechanically becomes a new card for the director.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { MergeTrain } from "../merge/merge-train.js";

const execFileP = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileP("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

const hasConflictMarkers = (dir, files) =>
  files.some((file) => {
    try {
      return fs.readFileSync(path.join(dir, file), "utf8").includes("<<<<<<<");
    } catch {
      return false;
    }
  });

export class WorkerRunner {
  /**
   * @param {{board: import("./board-store.js").BoardStore, repoDir: string,
   *   engineFactory: (opts: {name: string, cwd: string, tier: string}) => object,
   *   workRoot?: string, testCommand?: string[]|null, timeoutMs?: number}} opts
   */
  constructor({ board, repoDir, engineFactory, workRoot, testCommand = null, timeoutMs = 15 * 60_000 }) {
    this.board = board;
    this.repoDir = repoDir;
    this.engineFactory = engineFactory;
    this.workRoot = workRoot || path.join(repoDir, ".worktrees");
    this.testCommand = testCommand;
    this.timeoutMs = timeoutMs;
    this.train = new MergeTrain({ repoDir, testCommand });
  }

  async runCard(id) {
    const card = this.board.getCard(id);
    if (card.status !== "queued") {
      throw new Error(`card ${id} is ${card.status}, not queued`);
    }
    const unmet = card.deps.filter((dep) => {
      try {
        return this.board.getCard(dep).status !== "merged";
      } catch {
        return true;
      }
    });
    if (unmet.length) {
      throw new Error(`card ${id} deps not merged: ${unmet.join(", ")}`);
    }
    const branch = `task/${id}`;
    let baseSha = card.baseSha;
    if (!baseSha) {
      try {
        baseSha = await git(this.repoDir, ["rev-parse", "main"]);
      } catch {
        baseSha = null;
      }
    }
    const worktree = path.join(this.workRoot, id);
    // Claim the card first: setup failures below must land as "failed",
    // not as an exception escaping runCard with the card stuck queued.
    await this.board.setStatus(id, "running", { branch, baseSha, worktree });

    try {
      fs.mkdirSync(this.workRoot, { recursive: true });
      const registered = (await git(this.repoDir, ["worktree", "list", "--porcelain"]).catch(() => ""))
        .split("\n")
        .some((line) => line === `worktree ${worktree}`);
      if (!registered) {
        try {
          await git(this.repoDir, ["worktree", "add", "-b", branch, worktree, baseSha]);
        } catch {
          // retry after a crash: the branch already exists, reuse it as-is
          await git(this.repoDir, ["worktree", "add", worktree, branch]);
        }
      }
      const report = await this.runAgentSession({
        name: `worker-${id}`,
        cwd: worktree,
        tier: card.tier,
        prompt: [
          `You are a worker on card ${id}: ${card.title}`,
          `Goal: ${card.goal}`,
          `You may only change files under: ${card.scope.join(", ")}`,
          "Make the change, run the project's tests if there are any, then reply with a short report of what you did.",
        ].join("\n"),
      });

      const dirty = await git(worktree, ["status", "--porcelain"]);
      if (dirty) {
        await git(worktree, ["add", "-A"]);
        await git(worktree, ["commit", "-qm", `${id}: ${card.title}`]);
      }
      const ahead = Number(await git(worktree, ["rev-list", "--count", `${baseSha}..${branch}`]));
      if (ahead === 0) {
        await this.board.setStatus(id, "failed", { failReason: "worker produced no commits", report });
        return { status: "failed", reason: "no-commits" };
      }

      const merge = await this.train.attemptMerge({ branch, scope: card.scope, title: card.title });
      if (merge.status === "merged") {
        await this.board.setStatus(id, "review", { report });
        await this.board.setStatus(id, "merged", { report });
        await git(this.repoDir, ["branch", "-D", branch]).catch(() => {});
        return { status: "merged", mergeCommit: merge.mergeCommit };
      }
      if (merge.status === "scope-violation") {
        const reason = `worker changed files outside its scope: ${merge.outOfScope.join(", ")}`;
        await this.board.setStatus(id, "failed", { failReason: reason, report });
        return { status: "failed", reason: "scope-violation" };
      }
      if (merge.status === "empty") {
        await this.board.setStatus(id, "failed", { failReason: "branch has no commits ahead of base", report });
        return { status: "failed", reason: "empty" };
      }
      if (merge.status === "dirty-base") {
        await this.escalate(card, "dirty-base", card.scope, "main worktree has uncommitted changes; commit or stash them before merging");
        return { status: "blocked", reason: "dirty-base" };
      }
      if (merge.status === "tests-failed") {
        await this.escalate(card, "tests-failed", card.scope, `merged head fails tests:\n${merge.testOutput}`);
        return { status: "blocked", reason: "tests-failed" };
      }
      // conflict -> phase B merger agent
      const resolved = await this.runMerger(card, merge);
      if (resolved) {
        await this.board.setStatus(id, "review", { report });
        await this.board.setStatus(id, "merged", { report });
        await git(this.repoDir, ["branch", "-D", branch]).catch(() => {});
        return { status: "merged", via: "merger", mergeCommit: resolved };
      }
      await this.escalate(card, "merge-conflict", merge.conflictedFiles, `unresolvable conflicts in: ${merge.conflictedFiles.join(", ")}`);
      return { status: "blocked", reason: "merge-conflict" };
    } catch (err) {
      const current = this.board.getCard(id).status;
      if (current === "running") {
        await this.board.setStatus(id, "failed", { failReason: err.message }).catch(() => {});
      }
      return { status: "failed", reason: err.message };
    } finally {
      await git(this.repoDir, ["worktree", "remove", "--force", worktree]).catch(() => {
        fs.rmSync(worktree, { recursive: true, force: true });
      });
    }
  }

  /** Phase B: a fresh agent session inside a conflicted merge worktree. */
  async runMerger(card, merge) {
    const dir = fs.mkdtempSync(path.join(this.workRoot, "..", "merger-"));
    try {
      await git(this.repoDir, ["worktree", "add", "--detach", dir, "main"]);
      let conflicted = false;
      try {
        await git(dir, ["merge", "--no-ff", "--no-edit", merge.branch]);
      } catch {
        conflicted = true;
      }
      if (!conflicted) return null;
      await this.runAgentSession({
        name: `merger-${card.id}`,
        cwd: dir,
        tier: card.tier,
        prompt: [
          `You are resolving a merge conflict for card ${card.id} (${card.title}).`,
          `Branch ${merge.branch} is being merged into main. Conflicted files: ${merge.conflictedFiles.join(", ")}`,
          "Resolve only the mechanical conflicts: keep both sides' intent where they touch different lines, prefer the main side where they truly overlap. Do not change behavior beyond the resolution, do not touch other files.",
          "When done, every file must be free of conflict markers. Reply with what you resolved.",
        ].join("\n"),
      });
      const unmerged = await git(dir, ["ls-files", "-u"]);
      if (unmerged) {
        await git(dir, ["add", "-A"]).catch(() => {});
      }
      const stillUnmerged = await git(dir, ["ls-files", "-u"]);
      if (stillUnmerged || hasConflictMarkers(dir, merge.conflictedFiles)) {
        await git(dir, ["merge", "--abort"]).catch(() => {});
        return null;
      }
      if (this.testCommand) {
        const output = await this.train.runTests(dir);
        if (output !== null) {
          await git(dir, ["merge", "--abort"]).catch(() => {});
          return null;
        }
      }
      await git(dir, ["add", "-A"]);
      await git(dir, ["commit", "-qm", `merge ${merge.branch} (${card.id})`]);
      const mergeCommit = await git(dir, ["rev-parse", "HEAD"]);
      const parents = (await git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"])).split(" ");
      if (parents.length < 3) {
        await git(dir, ["merge", "--abort"]).catch(() => {});
        return null; // not actually a merge commit: refuse to advance the base
      }
      const current = await git(this.repoDir, ["branch", "--show-current"]).catch(() => "");
      const dirty = current === "main" ? await git(this.repoDir, ["status", "--porcelain"]) : "x";
      await git(this.repoDir, ["update-ref", "refs/heads/main", mergeCommit]);
      if (current === "main" && !dirty) {
        await git(this.repoDir, ["reset", "--hard", "-q", mergeCommit]).catch(() => {});
      }
      return mergeCommit;
    } catch {
      return null;
    } finally {
      await git(this.repoDir, ["worktree", "remove", "--force", dir]).catch(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      });
    }
  }

  async escalate(card, type, scope, detail) {
    const escalation = await this.board.createCard({
      type,
      title: `${type}: ${card.title}`,
      goal: `${detail}\nOriginal card ${card.id} (${card.branch}) is blocked on this. Resolve it, then the director can re-run the merge.`,
      scope: scope.length ? scope : card.scope,
      deps: [card.id],
      tier: card.tier,
    });
    await this.board.setStatus(card.id, "blocked", { failReason: detail });
    return escalation;
  }

  /** Run one engine session to settled; returns its last text, capped. */
  async runAgentSession({ name, cwd, tier, prompt }) {
    const engine = this.engineFactory({ name, cwd, tier });
    let report = "";
    let settle;
    const settled = new Promise((resolve) => {
      settle = resolve;
    });
    const off = engine.onEvent((event) => {
      if (event.type === "text_end" && event.text) report = event.text;
      if (event.type === "settled") settle(event);
    });
    try {
      await engine.start();
      const timedOut = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${name} timed out after ${this.timeoutMs}ms`)), this.timeoutMs),
      );
      await engine.prompt(prompt);
      await Promise.race([settled, timedOut]);
      return report.slice(0, 4000);
    } finally {
      off();
      await engine.stop().catch(() => {});
    }
  }
}
