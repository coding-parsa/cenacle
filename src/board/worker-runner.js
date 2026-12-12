// WorkerRunner: executes one board card end to end — worktree + branch,
// a worker engine session, a commit of whatever it left behind, then the
// merge train. Conflicts go to a merger agent session (phase B); anything
// it cannot resolve mechanically becomes a new card for the director.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { MergeTrain } from "../merge/merge-train.js";
import { decideReviewLoop } from "./review-loop.js";
import { publishCard } from "./publish.js";
import { ActivityLog } from "./activity-log.js";

const execFileP = promisify(execFile);

const MAX_MODELS = 20;

async function git(cwd, args) {
  const { stdout } = await execFileP("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

const sumUsage = (a, b) => {
  if (!a) return b || null;
  if (!b) return a;
  return {
    input: (a.input || 0) + (b.input || 0),
    output: (a.output || 0) + (b.output || 0),
    total: (a.total || 0) + (b.total || 0),
    cost: (a.cost || 0) + (b.cost || 0),
  };
};

/**
 * Folder knowledge for a card: CONTEXT.md from the repo root and every
 * scope directory (walking up to the root), capped so a verbose folder
 * cannot blow the worker's prompt budget.
 */
export function readContextFiles(repoDir, scope = [], capChars = 12_000) {
  const dirs = new Set([repoDir]);
  for (const entry of scope) {
    let dir = path.resolve(repoDir, entry);
    if (!entry.endsWith("/")) dir = path.dirname(dir);
    while (dir.startsWith(repoDir)) {
      dirs.add(dir);
      if (dir === repoDir) break;
      dir = path.dirname(dir);
    }
  }
  const parts = [];
  let total = 0;
  let realRoot = repoDir;
  try {
    realRoot = fs.realpathSync(repoDir);
  } catch {
    // lexical root stands
  }
  for (const dir of [...dirs].sort()) {
    const file = path.join(dir, "CONTEXT.md");
    if (!fs.existsSync(file)) continue;
    try {
      const real = fs.realpathSync(file);
      if (real !== realRoot && !real.startsWith(`${realRoot}/`)) continue; // symlinked outside: never inject
    } catch {
      continue;
    }
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(repoDir, file);
    const head = `Folder knowledge (${rel}):\n`;
    const room = capChars - total - head.length;
    if (room <= 0) break;
    const block = head + (content.length > room ? `${content.slice(0, room)}…[truncated]` : content);
    total += block.length;
    parts.push(block);
  }
  return parts.join("\n\n");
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
  constructor({
    board, repoDir, engineFactory, workRoot, testCommand = null, timeoutMs = 15 * 60_000,
    redTeam = false, reviewBudgetMs = 30 * 60_000, resolveRepoDir = null,
    publishMode = null, publishRemote = "origin", budgetPollMs = 2000, activityLog = null, onEvent = null,
  }) {
    this.onEvent = onEvent; // audit tap (observability only)
    this.board = board;
    this.repoDir = repoDir;
    this.engineFactory = engineFactory;
    this.workRoot = workRoot || path.join(repoDir, ".worktrees");
    this.testCommand = testCommand;
    this.timeoutMs = timeoutMs;
    this.redTeam = redTeam;
    this.reviewBudgetMs = reviewBudgetMs;
    this.publishMode = publishMode;
    this.publishRemote = publishRemote;
    this.budgetPollMs = budgetPollMs;
    this.activeEngines = new Set();
    this.train = new MergeTrain({ repoDir, testCommand });
    this.resolveRepoDir = resolveRepoDir || (async () => repoDir);
    // Transcripts live beside board.json by default; logging is best-effort
    // observability and must never break a run (see tryActivity below).
    this.activityLog =
      activityLog ||
      (board && board.file ? new ActivityLog({ dir: path.join(path.dirname(board.file), "worker-logs") }) : null);
    this.cardActivity = new Map(); // cardId -> {turns, tools, sessions, lastAt} (worker sessions)
    this.cardModels = new Map(); // cardId -> ["provider/model", ...] in order of first use per stretch
    this.cardWriteChains = new Map(); // per-card serialized activity+models writes
  }

  #audit(event) {
    try {
      this.onEvent?.(event);
    } catch {
      // a broken audit tap must never break a run
    }
  }

  /** Full replayable transcript for one card: {cardId, turns, tools, sessions}. */
  activityFor(cardId) {
    try {
      if (this.activityLog) return this.activityLog.read(cardId);
    } catch {
      // fall through to the empty shape
    }
    return { cardId: String(cardId), turns: 0, tools: 0, sessions: [] };
  }

  countersFor(cardId) {
    let counters = this.cardActivity.get(cardId);
    if (counters) return counters;
    let existing = null;
    try {
      existing = this.board.getCard(cardId)?.activity || null;
    } catch {
      existing = null; // card already gone (board reset): start from zero
    }
    // The card summary is written per event and can lag the transcript when
    // the process dies between the two (kill -9 mid-run). On a cold start
    // (fresh runner after a restart) resume from whichever is ahead — the
    // transcript is the record the user opens, so the counts must not
    // disagree with it. This runs once per card per process, at session start.
    let logged = null;
    try {
      if (this.activityLog && typeof this.activityLog.read === "function") {
        logged = this.activityLog.read(cardId);
      }
    } catch {
      logged = null; // logging is best-effort; the summary alone still works
    }
    const loggedSessions = logged ? logged.sessions.filter((s) => s.role === "worker").length : 0;
    const ahead = (summary, transcript) => Math.max(summary || 0, transcript || 0);
    counters = {
      turns: ahead(Number.isFinite(existing?.turns) ? existing.turns : 0, logged?.turns),
      tools: ahead(Number.isFinite(existing?.tools) ? existing.tools : 0, logged?.tools),
      sessions: ahead(Number.isFinite(existing?.sessions) ? existing.sessions : 0, loggedSessions),
      lastAt: existing?.lastAt ?? null,
    };
    this.cardActivity.set(cardId, counters);
    return counters;
  }

  /**
   * Persist activity + model trail together, serialized per card, with the
   * snapshot taken at write time (not enqueue time). One chain for both
   * fields: separate chains could interleave refresh/save cycles and a
   * stale whole-card merge could silently regress the other field.
   */
  persistCardState(cardId) {
    const previous = this.cardWriteChains.get(cardId) || Promise.resolve();
    const write = previous
      .then(() =>
        this.board.updateCard(cardId, {
          activity: { ...this.countersFor(cardId) },
          models: [...this.modelsFor(cardId)],
        }),
      )
      .catch(() => {}); // a lost write self-heals on the next event
    this.cardWriteChains.set(cardId, write);
    return write;
  }

  noteActivityEvent(cardId, role, event) {
    if (!cardId || role !== "worker") return;
    const counters = this.countersFor(cardId);
    if (event.type === "turn_ended") counters.turns += 1;
    else if (event.type === "tool_start") counters.tools += 1;
    else return;
    counters.lastAt = Date.now();
    this.persistCardState(cardId);
  }

  noteSessionStart(cardId, role) {
    if (!cardId || role !== "worker") return;
    const counters = this.countersFor(cardId);
    counters.sessions += 1;
    counters.lastAt = Date.now();
    this.persistCardState(cardId);
  }

  tryActivity(fn) {
    try {
      return fn();
    } catch {
      return null;
    }
  }

  /** Board reset hook (new chat): drop counters and archive the transcripts. */
  resetActivity() {
    this.cardActivity.clear();
    this.cardModels.clear();
    this.cardWriteChains.clear();
    this.tryActivity(() => this.activityLog?.reset());
  }

  modelsFor(cardId) {
    let models = this.cardModels.get(cardId);
    if (models) return models;
    let existing = [];
    try {
      const held = this.board.getCard(cardId)?.models;
      if (Array.isArray(held)) existing = held.filter((m) => typeof m === "string" && m).slice(0, MAX_MODELS);
    } catch {
      existing = []; // card already gone (board reset): start from zero
    }
    models = [...existing];
    this.cardModels.set(cardId, models);
    return models;
  }

  /** (Model writes ride persistCardState's chain — see there.) */

  /**
   * Record the exact model that is about to run / just ran. Every agent
   * session for the card appends (worker, red-team, merger): the trail is
   * the task's full model history. Consecutive repeats collapse (pi names
   * the model on both message_start and message_end of the same turn);
   * a later return to an earlier model is kept — that change really happened.
   */
  noteModel(cardId, event) {
    if (!cardId) return;
    const provider = typeof event.provider === "string" ? event.provider.trim() : "";
    const modelId = typeof event.modelId === "string" ? event.modelId.trim() : "";
    if (!provider || !modelId) return;
    const label = `${provider}/${modelId}`.slice(0, 200);
    const models = this.modelsFor(cardId);
    if (models[models.length - 1] === label || models.length >= MAX_MODELS) return;
    models.push(label);
    this.persistCardState(cardId);
  }

  trainFor(card, repoDir = this.repoDir) {
    const command = card.verifyCommand || this.testCommand;
    return new MergeTrain({ repoDir, testCommand: command });
  }

  workerPrompt(card, findings = [], contextText = "") {
    const lines = [
      `You are a worker on card ${card.id}: ${card.title}`,
      `Goal: ${card.goal}`,
      `You may only change files under: ${card.scope.join(", ")}`,
    ];
    if (contextText) lines.push(contextText);
    if (card.acceptance?.length) lines.push(`Acceptance criteria:\n${card.acceptance.map((a) => `- ${a}`).join("\n")}`);
    if (findings.length) {
      lines.push(
        "A reviewer found these blocking problems in your previous attempt. Fix them:",
        ...findings.map((f) => `- [${f.key}] ${f.detail || ""}`),
      );
    }
    lines.push(
      "Terminology: in this harness a 'bot' is a folder-bound director session created by the main director (bot_add/bot_send) — never a Telegram/Slack/Discord chat bot unless the task explicitly says so.",
    );
    if (card.deliverable === "report") {
      lines.push("Your deliverable is the report text itself — no commits needed. Keep it complete rather than long: finish every sentence and table row you start, and stop with a closing summary line.");
    }
    lines.push(
      "If your change touches code, run the tests relevant to your scope (not the whole project suite unless your scope is the whole repo). When writing a large file, build it in chunks across several tool calls so no single response is cut off mid-file. Then reply with a short report.",
    );
    return lines.join("\n");
  }

  parseFindings(text) {
    if (!text) return [];
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return [];
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((f) => f && typeof f.key === "string" && f.key)
        .map((f) => ({
          key: String(f.key),
          severity: f.severity === "blocking" ? "blocking" : "advisory",
          reproduced: f.reproduced === true,
          detail: String(f.detail || ""),
        }));
    } catch {
      return [];
    }
  }

  /**
   * Red-team gate: mechanical verify first, then (optionally) a read-only
   * reviewer agent. Blocking findings loop back to the worker under
   * decideReviewLoop's policy; advisory findings never block.
   */
  async reviewLoop(card, worktree, repoDir = this.repoDir, contextText = "", reportText = "", initialUsage = null) {
    const train = this.trainFor(card, repoDir);
    let round = card.reviewRound || 0;
    let previousKeys = card.reviewKeys || [];
    let usage = initialUsage;
    const startedAt = Date.now();
    for (;;) {
      const findings = [];
      if (train.testCommand) {
        const output = await train.runTests(worktree);
        if (output !== null) {
          findings.push({ key: "verify-command", severity: "blocking", reproduced: true, detail: output });
        }
      }
      if (this.redTeam) {
        const beforeSha = await git(worktree, ["rev-parse", "HEAD"]).catch(() => "");
        const beforeStatus = await git(worktree, ["status", "--porcelain"]).catch(() => "");
        const { report, stats: redStats } = await this.runAgentSession({
          name: `redteam-${card.id}`,
          cardId: card.id,
          role: "redteam",
          budget: this.budgetOf(card),
          budgetBase: usage,
          cwd: worktree,
          tier: card.tier,
          prompt: [
            `You are a red-team reviewer for card ${card.id}: ${card.title}. Goal: ${card.goal}`,
            "Inspect the diff against the base branch (git diff) and the changed files. Hunt for bugs, security holes, and edge cases that break the acceptance criteria:",
            ...(card.acceptance?.length ? card.acceptance.map((a) => `- ${a}`) : ["- (no explicit acceptance criteria)"]),
            ...(card.deliverable === "report" && reportText ? [`The worker's deliverable is this report:\n${reportText}`] : []),
            "You are READ-ONLY: do not edit any file. Reply with ONLY a JSON array of findings: [{\"key\":\"short-id\",\"severity\":\"blocking|advisory\",\"reproduced\":true|false,\"detail\":\"what and how to reproduce\"}]. Empty array if clean.",
          ].join("\n"),
        });
        findings.push(...this.parseFindings(report));
        usage = sumUsage(usage, redStats);
        const afterSha = await git(worktree, ["rev-parse", "HEAD"]).catch(() => "");
        const afterStatus = await git(worktree, ["status", "--porcelain"]).catch(() => "");
        if (afterSha !== beforeSha || afterStatus !== beforeStatus) {
          await git(worktree, ["checkout", "--", "."]).catch(() => {});
          await git(worktree, ["clean", "-fd"]).catch(() => {});
          findings.push({
            key: "redteam-modified-branch",
            severity: "blocking",
            reproduced: true,
            detail: "reviewer changed the branch under review; its changes were discarded",
          });
        }
      }
      const deduped = [...new Map(findings.map((f) => [f.key, f])).values()];
      const decision = decideReviewLoop({
        round,
        findings: deduped,
        previousBlockingKeys: previousKeys,
        elapsedMs: Date.now() - startedAt,
        budgetMs: this.reviewBudgetMs,
      });
      await this.board.updateCard(card.id, {
        reviewRound: round,
        reviewKeys: decision.blockingKeys,
        reviewFindings: deduped,
      });
      this.#audit({
        actor: "redteam",
        type: "redteam_round",
        cardId: card.id,
        botId: card.botId || null,
        round,
        findings: deduped.length,
        blocking: decision.blockingKeys?.length || 0,
        action: decision.action,
      });
      if (decision.action === "pass") return { ok: true, findings: deduped, usage };
      if (decision.action === "escalate") return { ok: false, reason: decision.reason, findings: deduped, usage };
      const blocking = deduped.filter((f) => decision.blockingKeys.includes(f.key));
      const { stats: fixStats } = await this.runAgentSession({
        name: `worker-${card.id}`,
        cardId: card.id,
        role: "worker",
        cwd: worktree,
        tier: card.tier,
        prompt: this.workerPrompt(card, blocking, contextText),
        budget: this.budgetOf(card),
        budgetBase: usage,
      });
      usage = sumUsage(usage, fixStats);
      const dirty = await git(worktree, ["status", "--porcelain"]);
      if (dirty) {
        await git(worktree, ["add", "-A"]);
        await git(worktree, ["commit", "-qm", `${card.id}: fix round ${decision.nextRound}`]);
      }
      previousKeys = decision.blockingKeys;
      round = decision.nextRound;
    }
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
    const repoDir = await this.resolveRepoDir(card);
    let baseSha = card.baseSha;
    if (!baseSha) {
      try {
        baseSha = await git(repoDir, ["rev-parse", "main"]);
      } catch {
        baseSha = null;
      }
    }
    const worktree = path.join(this.workRoot, id);
    // Claim the card first: setup failures below must land as "failed",
    // not as an exception escaping runCard with the card stuck queued.
    await this.board.setStatus(id, "running", { branch, baseSha, worktree });
    this.#audit({
      actor: "runner",
      type: "worker_run_started",
      cardId: id,
      botId: card.botId || null,
      tier: card.tier,
      branch,
      worktree,
      resumed: Boolean(card.branch), // a resumed card already carried a branch
    });

    try {
      try {
        await git(repoDir, ["rev-parse", "--git-dir"]);
      } catch {
        const reason = `working folder ${repoDir} is not a git repository — board cards need one (point CENACLE_CWD at a repo)`;
        await this.board.setStatus(id, "failed", { failReason: reason });
        return { status: "failed", reason: "not-a-git-repo" };
      }
      fs.mkdirSync(this.workRoot, { recursive: true });
      const registered = (await git(repoDir, ["worktree", "list", "--porcelain"]).catch(() => ""))
        .split("\n")
        .some((line) => line === `worktree ${worktree}`);
      if (!registered) {
        try {
          await git(repoDir, ["worktree", "add", "-b", branch, worktree, baseSha]);
        } catch {
          // retry after a crash: the branch already exists, reuse it as-is
          await git(repoDir, ["worktree", "add", worktree, branch]);
        }
      } else {
        // Crash leftover: the previous attempt died mid-git-operation.
        // Clear its stale index.lock and half-finished merge state before
        // anyone touches the worktree again (this card runs nowhere else
        // concurrently — the scheduler owns one execution per card id).
        try {
          const rawGitDir = await git(worktree, ["rev-parse", "--git-dir"]);
          const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(worktree, rawGitDir);
          fs.rmSync(path.join(gitDir, "index.lock"), { force: true });
          await git(worktree, ["merge", "--abort"]).catch(() => {});
        } catch {
          // best effort: a healthy reused worktree needs neither
        }
      }
      const contextText = readContextFiles(repoDir, card.scope);
      const { report, stats: workerStats } = await this.runAgentSession({
        name: `worker-${id}`,
        cardId: id,
        role: "worker",
        cwd: worktree,
        tier: card.tier,
        prompt: this.workerPrompt(card, [], contextText),
        budget: this.budgetOf(card),
      });
      if (workerStats) await this.board.updateCard(id, { usage: workerStats }).catch(() => {});
      {
        const act = this.cardActivity.get(id);
        this.#audit({
          actor: "runner",
          type: "worker_finished",
          cardId: id,
          botId: card.botId || null,
          turns: act?.turns || 0,
          tools: act?.tools || 0,
          models: [...(this.cardModels.get(id) || [])],
        });
      }

      const dirty = await git(worktree, ["status", "--porcelain"]);
      if (dirty) {
        await git(worktree, ["add", "-A"]);
        await git(worktree, ["commit", "-qm", `${id}: ${card.title}`]);
      }
      const ahead = Number(await git(worktree, ["rev-list", "--count", `${baseSha}..${branch}`]));
      const reportDeliverable = card.deliverable === "report" && ahead === 0;
      if (ahead === 0 && !reportDeliverable) {
        await this.board.setStatus(id, "failed", { failReason: "worker produced no commits", report });
        return { status: "failed", reason: "no-commits" };
      }

      const review = await this.reviewLoop(card, worktree, repoDir, contextText, report, workerStats);
      let totalUsage = review.usage || workerStats;
      if (totalUsage) await this.board.updateCard(id, { usage: totalUsage }).catch(() => {});
      if (!review.ok) {
        const detail = review.findings
          .filter((f) => f.severity === "blocking")
          .map((f) => `${f.key}: ${f.detail || ""}`)
          .join("\n");
        await this.board.setStatus(id, "blocked", {
          failReason: `red-team escalated: ${review.reason}${detail ? `\n${detail}` : ""}`,
          report,
        });
        return { status: "blocked", reason: "red-team-escalated", findings: review.findings };
      }
      if (reportDeliverable) {
        // The deliverable is the worker's report itself; nothing to merge.
        this.#audit({ actor: "runner", type: "merge_result", cardId: id, botId: card.botId || null, status: "merged", via: "report" });
        await this.board.setStatus(id, "review", { report });
        await this.board.setStatus(id, "merged", { report });
        await git(repoDir, ["branch", "-D", branch]).catch(() => {});
        return { status: "merged", via: "report" };
      }

      const merge = await this.trainFor(card, repoDir).attemptMerge({ branch, scope: card.scope, title: card.title });
      this.#audit({
        actor: "runner",
        type: "merge_result",
        cardId: id,
        botId: card.botId || null,
        status: merge.status,
        mergeCommit: merge.mergeCommit || null,
        conflicted: merge.conflictedFiles?.length || 0,
        outOfScope: merge.outOfScope?.length || 0,
      });
      if (merge.status === "merged") {
        await this.board.setStatus(id, "review", { report });
        await this.board.setStatus(id, "merged", { report });
        const publish = await this.publishResult(card, repoDir, branch);
        await git(repoDir, ["branch", "-D", branch]).catch(() => {});
        return { status: "merged", mergeCommit: merge.mergeCommit, publish };
      }
      if (merge.status === "scope-violation") {
        const reason = `worker changed files outside its scope: ${merge.outOfScope.join(", ")}`;
        await this.board.setStatus(id, "failed", { failReason: reason, report });
        return { status: "failed", reason: "scope-violation" };
      }
      if (merge.status === "empty") {
        // Resume after a crash that landed the merge but not the status:
        // the branch tip is already contained in main. That is success,
        // not an empty branch.
        const alreadyMerged = await git(repoDir, ["merge-base", "--is-ancestor", branch, "main"])
          .then(() => true)
          .catch(() => false);
        if (alreadyMerged) {
          await this.board.setStatus(id, "review", { report });
          await this.board.setStatus(id, "merged", { report });
          const publish = await this.publishResult(card, repoDir, branch);
          await git(repoDir, ["branch", "-D", branch]).catch(() => {});
          return { status: "merged", via: "already-merged", publish };
        }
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
      const resolved = await this.runMerger(card, merge, repoDir, totalUsage);
      if (resolved) {
        totalUsage = sumUsage(totalUsage, resolved.stats);
        if (totalUsage) await this.board.updateCard(id, { usage: totalUsage }).catch(() => {});
        await this.board.setStatus(id, "review", { report });
        await this.board.setStatus(id, "merged", { report });
        const publish = await this.publishResult(card, repoDir, branch);
        await git(repoDir, ["branch", "-D", branch]).catch(() => {});
        return { status: "merged", via: "merger", mergeCommit: resolved.mergeCommit, publish };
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
      await git(repoDir, ["worktree", "remove", "--force", worktree]).catch(() => {
        fs.rmSync(worktree, { recursive: true, force: true });
      });
    }
  }

  /** Phase B: a fresh agent session inside a conflicted merge worktree. */
  async runMerger(card, merge, repoDir = this.repoDir, budgetBase = null) {
    const dir = fs.mkdtempSync(path.join(this.workRoot, "..", "merger-"));
    try {
      await git(repoDir, ["worktree", "add", "--detach", dir, "main"]);
      let conflicted = false;
      try {
        await git(dir, ["merge", "--no-ff", "--no-edit", merge.branch]);
      } catch {
        conflicted = true;
      }
      if (!conflicted) return null;
      const { stats: mergerStats } = await this.runAgentSession({
        name: `merger-${card.id}`,
        cardId: card.id,
        role: "merger",
        cwd: dir,
        tier: card.tier,
        budget: this.budgetOf(card),
        budgetBase,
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
      const current = await git(repoDir, ["branch", "--show-current"]).catch(() => "");
      const dirty = current === "main" ? await git(repoDir, ["status", "--porcelain"]) : "x";
      await git(repoDir, ["update-ref", "refs/heads/main", mergeCommit]);
      if (current === "main" && !dirty) {
        await git(repoDir, ["reset", "--hard", "-q", mergeCommit]).catch(() => {});
      }
      return { mergeCommit, stats: mergerStats };
    } catch {
      return null;
    } finally {
      await git(repoDir, ["worktree", "remove", "--force", dir]).catch(() => {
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
      botId: card.botId || null, // the escalation belongs to the same bot's repo/section
    });
    await this.board.setStatus(card.id, "blocked", { failReason: detail });
    this.#audit({
      actor: "runner",
      type: "card_escalated",
      cardId: card.id,
      escalationId: escalation.id,
      escType: type,
      botId: card.botId || null,
    });
    return escalation;
  }

  /** Stop every in-flight worker/merger/red-team engine (server shutdown). */
  async stopAll() {
    const engines = [...this.activeEngines];
    this.activeEngines.clear();
    await Promise.all(engines.map((e) => e.stop().catch(() => {})));
  }

  budgetOf(card) {
    if (!card || (card.maxTokens == null && card.maxCost == null)) return null;
    return { maxTokens: card.maxTokens ?? Infinity, maxCost: card.maxCost ?? Infinity };
  }

  async publishResult(card, repoDir, branch) {
    if (!this.publishMode) return null;
    const result = await publishCard({
      repoDir,
      branch,
      mode: this.publishMode,
      remote: this.publishRemote,
      title: `${card.id}: ${card.title}`,
    });
    await this.board.updateCard(card.id, { publish: result }).catch(() => {});
    this.#audit({ actor: "runner", type: "publish_result", cardId: card.id, botId: card.botId || null, mode: this.publishMode, result });
    return result;
  }

  /** Run one engine session to settled; returns {report, stats}. */
  async runAgentSession({ name, cwd, tier, prompt, budget = null, budgetBase = null, cardId = null, role = "worker" }) {
    const engine = this.engineFactory({ name, cwd, tier });
    this.activeEngines.add(engine);
    // Initialize counters BEFORE sessionStart appends this session's start
    // record, or the transcript-based resume would double-count it.
    if (cardId) this.countersFor(cardId);
    const activitySeq = cardId
      ? this.tryActivity(() => this.activityLog?.sessionStart(cardId, { role, name, prompt }))
      : null;
    if (cardId) this.noteSessionStart(cardId, role);
    let report = "";
    let settle;
    const settled = new Promise((resolve) => {
      settle = resolve;
    });
    let settledDone = false;
    const off = engine.onEvent((event) => {
      if (event.type === "text_end" && event.text) report = event.text;
      if (cardId) {
        if (activitySeq != null) this.tryActivity(() => this.activityLog.recordEvent(cardId, activitySeq, event));
        this.noteActivityEvent(cardId, role, event);
        if (event.type === "model_selected") this.noteModel(cardId, event);
      }
      if (event.type === "settled") {
        settledDone = true;
        settle(event);
      }
    });
    let timer = null;
    let outcome = "settled";
    let errorText = "";
    try {
      await engine.start();
      const timedOut = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name} timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
      });
      await engine.prompt(prompt);
      let budgetError = null;
      const budgetWatcher = budget
        ? (async () => {
            while (!settledDone) {
              await new Promise((r) => setTimeout(r, this.budgetPollMs));
              if (settledDone) return;
              if (typeof engine.sessionStats !== "function") return;
              const raw = await engine.sessionStats().catch(() => null);
              const tokens = raw?.tokens?.total ?? 0;
              const cost = raw?.cost ?? 0;
              const totalTokens = tokens + (budgetBase?.total || 0);
              const totalCost = cost + (budgetBase?.cost || 0);
              if (totalTokens > budget.maxTokens || totalCost > budget.maxCost) {
                budgetError = new Error(
                  `budget exceeded: tokens ${totalTokens} (max ${budget.maxTokens}), cost ${totalCost} (max ${budget.maxCost})`,
                );
                await engine.abort?.().catch(() => {});
                throw budgetError;
              }
            }
          })()
        : new Promise(() => {});
      await Promise.race([settled, timedOut, budgetWatcher]);
      if (budgetError) throw budgetError;
      let stats = null;
      if (typeof engine.sessionStats === "function") {
        try {
          const raw = await engine.sessionStats();
          const tokens = (raw && raw.tokens) || {};
          stats = {
            input: tokens.input || 0,
            output: tokens.output || 0,
            total: tokens.total || 0,
            cost: raw && raw.cost != null ? raw.cost : 0,
          };
        } catch {
          stats = null;
        }
      }
      if (budget && stats) {
        const totalTokens = stats.total + (budgetBase?.total || 0);
        const totalCost = stats.cost + (budgetBase?.cost || 0);
        if (totalTokens > budget.maxTokens || totalCost > budget.maxCost) {
          throw new Error(
            `budget exceeded: tokens ${totalTokens} (max ${budget.maxTokens}), cost ${totalCost} (max ${budget.maxCost})`,
          );
        }
      }
      return { report: report.slice(0, 4000), stats };
    } catch (err) {
      outcome = "error";
      errorText = err.message;
      throw err;
    } finally {
      if (cardId && activitySeq != null) {
        this.tryActivity(() => this.activityLog.sessionEnd(cardId, activitySeq, { outcome, error: errorText }));
      }
      if (cardId) await this.persistCardState(cardId);
      if (timer) clearTimeout(timer);
      off();
      this.activeEngines.delete(engine);
      await engine.stop().catch(() => {});
    }
  }
}
