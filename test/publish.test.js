import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { publishCard } from "../src/board/publish.js";

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-"));
  const bare = path.join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@e.c"]);
  git(repo, ["config", "user.name", "T"]);
  git(repo, ["remote", "add", "origin", bare]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  git(repo, ["push", "-q", "origin", "main"]);
  return { dir, repo, bare };
}

test("push-main publishes the merged base to the remote", async () => {
  const { repo, bare } = setup();
  git(repo, ["checkout", "-qb", "task/t1"]);
  fs.writeFileSync(path.join(repo, "x.txt"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "x"]);
  git(repo, ["checkout", "-q", "main"]);
  git(repo, ["merge", "-q", "--no-ff", "-m", "merge t1", "task/t1"]);
  const result = await publishCard({ repoDir: repo, mode: "push-main", isGhAvailable: async () => false });
  assert.equal(result.ok, true);
  assert.equal(result.pushed, "main");
  assert.equal(git(bare, ["rev-parse", "main"]), git(repo, ["rev-parse", "main"]));
});

test("pr mode pushes the branch and falls back gracefully without gh", async () => {
  const { repo, bare } = setup();
  git(repo, ["checkout", "-qb", "task/t2"]);
  fs.writeFileSync(path.join(repo, "y.txt"), "y\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "y"]);
  const result = await publishCard({
    repoDir: repo,
    branch: "task/t2",
    mode: "pr",
    title: "Add y",
    isGhAvailable: async () => false,
  });
  assert.equal(result.ok, true);
  assert.equal(result.pushed, "task/t2");
  assert.match(result.note, /gh not available/);
  assert.equal(git(bare, ["rev-parse", "task/t2"]), git(repo, ["rev-parse", "task/t2"]));
});

test("a dash-prefixed remote or branch is refused before git sees it", async () => {
  const { repo } = setup();
  const byRemote = await publishCard({ repoDir: repo, mode: "push-main", remote: "--upload-pack=touch /tmp/pwned" });
  assert.equal(byRemote.ok, false);
  assert.match(byRemote.error, /remote/);
  const byBranch = await publishCard({ repoDir: repo, mode: "pr", branch: "--upload-pack=x", isGhAvailable: async () => false });
  assert.equal(byBranch.ok, false);
  assert.match(byBranch.error, /branch/);
});

test("push-main refuses a non-fast-forward instead of forcing", async () => {
  const { dir, repo, bare } = setup();
  const other = path.join(dir, "other");
  execFileSync("git", ["clone", "-q", bare, other]);
  git(other, ["checkout", "-qb", "main", "origin/main"]);
  git(other, ["config", "user.email", "t@e.c"]);
  git(other, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(other, "remote-only.txt"), "remote\n");
  git(other, ["add", "."]);
  git(other, ["commit", "-qm", "remote advance"]);
  git(other, ["push", "-q", "origin", "main"]);
  fs.writeFileSync(path.join(repo, "local-only.txt"), "local\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "local advance"]);
  const result = await publishCard({ repoDir: repo, mode: "push-main" });
  assert.equal(result.ok, false);
  assert.match(result.error, /non-fast-forward|rejected/i);
  assert.equal(git(bare, ["rev-parse", "main"]), git(other, ["rev-parse", "main"]));
});

test("publish without a remote configured fails clearly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-noremote-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@e.c"]);
  git(dir, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "a"]);
  const result = await publishCard({ repoDir: dir, mode: "push-main", remote: "upstream" });
  assert.equal(result.ok, false);
  assert.match(result.error, /remote/);
});
