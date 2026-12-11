// MergeTrain: phase A of merging, deliberately mechanical. One branch is
// merged onto the base in a throwaway worktree; only a clean merge with
// green tests advances the base. Anything else merges nothing and reports
// back whether an agent (phase B) or the director (phase C) should look.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const execFileP = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileP("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

function inScope(file, scope) {
  return scope.some((entry) => {
    const prefix = entry.endsWith("/") ? entry : `${entry}/`;
    return file === entry || file.startsWith(prefix);
  });
}

export class MergeTrain {
  /**
   * @param {{repoDir: string, baseBranch?: string, testCommand?: string[]|null, testTimeoutMs?: number}} opts
   */
  constructor({ repoDir, baseBranch = "main", testCommand = null, testTimeoutMs = 300_000 }) {
    this.repoDir = repoDir;
    this.baseBranch = baseBranch;
    this.testCommand = testCommand;
    this.testTimeoutMs = testTimeoutMs;
  }

  async attemptMerge({ branch, scope = [], title = "" }) {
    const ahead = Number(await git(this.repoDir, ["rev-list", "--count", `${this.baseBranch}..${branch}`]));
    if (ahead === 0) return { status: "empty", branch, changedFiles: [] };

    // If the base is checked out here with uncommitted work, advancing the
    // ref would strand those edits against a new HEAD. Refuse up front.
    const current = await git(this.repoDir, ["branch", "--show-current"]).catch(() => "");
    if (current === this.baseBranch) {
      const dirty = await git(this.repoDir, ["status", "--porcelain"]);
      if (dirty) return { status: "dirty-base", branch, changedFiles: [] };
    }

    const changed = (await git(this.repoDir, ["diff", "--name-only", `${this.baseBranch}...${branch}`]))
      .split("\n")
      .filter(Boolean);
    const outOfScope = changed.filter((file) => !inScope(file, scope));
    if (outOfScope.length) {
      return { status: "scope-violation", branch, outOfScope, changedFiles: changed };
    }

    const base = await git(this.repoDir, ["rev-parse", this.baseBranch]);
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "merge-wt-"));
    try {
      await git(this.repoDir, ["worktree", "add", "--detach", worktree, this.baseBranch]);

      let merged = true;
      try {
        await git(worktree, ["merge", "--no-ff", "--no-edit", branch]);
      } catch {
        merged = false;
      }
      if (!merged) {
        const conflictedFiles = (await git(worktree, ["diff", "--name-only", "--diff-filter=U"]))
          .split("\n")
          .filter(Boolean)
          .sort();
        await git(worktree, ["merge", "--abort"]).catch(() => {});
        return {
          status: "conflict",
          branch,
          title,
          conflictedFiles,
          changedFiles: changed,
          escalation: {
            type: "merge-conflict",
            title: title || `Merge conflict merging ${branch}`,
            branch,
            base,
            scope,
            files: conflictedFiles,
          },
        };
      }

      const mergeCommit = await git(worktree, ["rev-parse", "HEAD"]);
      if (this.testCommand) {
        const testOutput = await this.runTests(worktree);
        if (testOutput !== null) {
          return { status: "tests-failed", branch, mergeCommit, changedFiles: changed, testOutput };
        }
      }

      // Decide sync the main worktree *before* moving the ref: afterwards
      // its files merely look dirty against the new HEAD.
      const current = await git(this.repoDir, ["branch", "--show-current"]).catch(() => "");
      const dirty = current === this.baseBranch ? await git(this.repoDir, ["status", "--porcelain"]) : "x";
      await git(this.repoDir, ["update-ref", `refs/heads/${this.baseBranch}`, mergeCommit]);
      if (current === this.baseBranch && !dirty) {
        await git(this.repoDir, ["reset", "--hard", "-q", mergeCommit]).catch(() => {});
      }
      return { status: "merged", branch, mergeCommit, changedFiles: changed };
    } finally {
      await git(this.repoDir, ["worktree", "remove", "--force", worktree]).catch(() => {
        fs.rmSync(worktree, { recursive: true, force: true });
      });
    }
  }

  /** @returns {Promise<string|null>} null when green, else the output tail. */
  async runTests(worktree) {
    const [cmd, ...args] = this.testCommand;
    try {
      const { stdout, stderr } = await execFileP(cmd, args, {
        cwd: worktree,
        encoding: "utf8",
        timeout: this.testTimeoutMs,
      });
      void stdout;
      void stderr;
      return null;
    } catch (err) {
      const out = `${err.stdout || ""}${err.stderr || ""}`.trim();
      return out.slice(-2000) || err.message;
    }
  }
}
