import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MergeTrain } from "../src/merge/merge-train.js";

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-train-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "line-a\n");
  fs.writeFileSync(path.join(dir, "b.txt"), "line-b\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "base"]);
  return dir;
}

function branchWith(dir, name, file, content) {
  git(dir, ["checkout", "-qb", name]);
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", name]);
  git(dir, ["checkout", "-q", "main"]);
}

test("a clean branch merges mechanically and the base advances", async () => {
  const dir = fixtureRepo();
  branchWith(dir, "task/1-clean", "b.txt", "line-b-changed\n");
  const train = new MergeTrain({ repoDir: dir, testCommand: ["node", "-e", "process.exit(0)"] });
  const result = await train.attemptMerge({ branch: "task/1-clean", scope: ["b.txt"] });
  assert.equal(result.status, "merged");
  assert.ok(result.mergeCommit);
  assert.equal(fs.readFileSync(path.join(dir, "b.txt"), "utf8"), "line-b-changed\n");
  assert.equal(git(dir, ["rev-parse", "main"]), result.mergeCommit);
});

test("a branch touching outside its scope is refused before merging", async () => {
  const dir = fixtureRepo();
  branchWith(dir, "task/2-scope", "a.txt", "sneaky\n");
  const base = git(dir, ["rev-parse", "main"]);
  const train = new MergeTrain({ repoDir: dir });
  const result = await train.attemptMerge({ branch: "task/2-scope", scope: ["b.txt"] });
  assert.equal(result.status, "scope-violation");
  assert.deepEqual(result.outOfScope, ["a.txt"]);
  assert.equal(git(dir, ["rev-parse", "main"]), base);
});

test("a conflict merges nothing and escalates with the conflicted files", async () => {
  const dir = fixtureRepo();
  git(dir, ["checkout", "-qb", "task/3-conflict"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "worker line\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "worker"]);
  git(dir, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "main line\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "main moves"]);
  const base = git(dir, ["rev-parse", "main"]);
  const train = new MergeTrain({ repoDir: dir });
  const result = await train.attemptMerge({ branch: "task/3-conflict", scope: ["a.txt"] });
  assert.equal(result.status, "conflict");
  assert.deepEqual(result.conflictedFiles, ["a.txt"]);
  assert.equal(result.escalation.type, "merge-conflict");
  assert.equal(result.escalation.branch, "task/3-conflict");
  assert.equal(git(dir, ["rev-parse", "main"]), base);
  assert.equal(git(dir, ["status", "--porcelain"]), "");
});

test("a branch with no commits ahead merges nothing and says empty", async () => {
  const dir = fixtureRepo();
  git(dir, ["branch", "task/5-empty"]);
  const base = git(dir, ["rev-parse", "main"]);
  const train = new MergeTrain({ repoDir: dir });
  const result = await train.attemptMerge({ branch: "task/5-empty", scope: ["a.txt"] });
  assert.equal(result.status, "empty");
  assert.equal(git(dir, ["rev-parse", "main"]), base);
});

test("a dirty main worktree refuses the merge instead of stranding files", async () => {
  const dir = fixtureRepo();
  branchWith(dir, "task/6-dirty", "b.txt", "changed\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "uncommitted edits\n");
  const base = git(dir, ["rev-parse", "main"]);
  const train = new MergeTrain({ repoDir: dir });
  const result = await train.attemptMerge({ branch: "task/6-dirty", scope: ["b.txt"] });
  assert.equal(result.status, "dirty-base");
  assert.equal(git(dir, ["rev-parse", "main"]), base);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "uncommitted edits\n");
});

test("clean merge but failing tests: base does not advance", async () => {
  const dir = fixtureRepo();
  branchWith(dir, "task/4-red", "b.txt", "broken\n");
  const base = git(dir, ["rev-parse", "main"]);
  const train = new MergeTrain({ repoDir: dir, testCommand: ["node", "-e", "process.exit(3)"] });
  const result = await train.attemptMerge({ branch: "task/4-red", scope: ["b.txt"] });
  assert.equal(result.status, "tests-failed");
  assert.equal(git(dir, ["rev-parse", "main"]), base);
});
