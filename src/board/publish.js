// publishCard: the outward-facing half of the merge train. Modes:
//  - push-main: fast-forward the remote's main to the local merged head
//  - pr: push the task branch and open a PR when gh is available, else
//        report the pushed branch so a human can open it themselves
// Everything is best-effort reporting: failures come back as {ok:false}
// with git's own words, never as thrown exceptions into the board loop.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileP("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

async function ghAvailable() {
  try {
    await execFileP("gh", ["--version"], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

export async function publishCard({
  repoDir,
  branch = null,
  mode = "push-main",
  remote = "origin",
  title = "",
  body = "",
  isGhAvailable = ghAvailable,
} = {}) {
  // git arguments from config/cards are validated before git sees them:
  // a leading dash would turn a value into an option (e.g. --upload-pack).
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) {
    return { ok: false, error: `invalid remote name: ${remote}` };
  }
  if (branch != null && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)) {
    return { ok: false, error: `invalid branch name: ${branch}` };
  }
  try {
    const remotes = (await git(repoDir, ["remote"])).split("\n").filter(Boolean);
    if (!remotes.includes(remote)) {
      return { ok: false, error: `remote "${remote}" is not configured (have: ${remotes.join(", ") || "none"})` };
    }
    if (mode === "push-main") {
      await git(repoDir, ["push", remote, "main"]);
      return { ok: true, pushed: "main", note: "merged main pushed" };
    }
    if (mode === "pr") {
      if (!branch) return { ok: false, error: "pr mode needs a branch" };
      await git(repoDir, ["push", "-u", remote, branch]);
      if (!(await isGhAvailable())) {
        return { ok: true, pushed: branch, note: `branch pushed; gh not available, open the PR manually` };
      }
      const { stdout } = await execFileP(
        "gh",
        ["pr", "create", "--base", "main", "--head", branch, "--title", title || branch, "--body", body],
        { cwd: repoDir, encoding: "utf8" },
      );
      return { ok: true, pushed: branch, pr: stdout.trim() };
    }
    return { ok: false, error: `unknown publish mode: ${mode}` };
  } catch (err) {
    const text = `${err.stdout || ""}${err.stderr || ""}`.trim() || err.message;
    return { ok: false, error: text.slice(-500) };
  }
}
