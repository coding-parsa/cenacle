import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardStore } from "../src/board/board-store.js";
import { CardScheduler } from "../src/board/scheduler.js";
import { WorkerRunner } from "../src/board/worker-runner.js";
import { ChatService } from "../src/app/chat-service.js";
import { BotService } from "../src/app/bot-service.js";

const tempBoard = (events) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-board-"));
  const board = new BoardStore({ file: path.join(dir, "board.json"), onEvent: (e) => events.push(e) });
  return { dir, board };
};
const card = (over = {}) => ({ title: "T", goal: "G", scope: ["x.txt"], ...over });

test("board: create, status transitions and sweep are recorded", async () => {
  const events = [];
  const { board } = tempBoard(events);
  const a = await board.createCard(card({ botId: "b1" }));
  await board.setStatus(a.id, "running");
  await board.sweepRunning("server restarted during run");
  const byType = (t) => events.filter((e) => e.type === t);
  assert.equal(byType("card_created").length, 1);
  assert.equal(byType("card_created")[0].cardId, a.id);
  assert.equal(byType("card_created")[0].botId, "b1");
  assert.equal(byType("card_created")[0].actor, "board");
  assert.deepEqual(byType("card_status").map((e) => [e.from, e.to]), [["queued", "running"], ["running", "queued"]]);
  assert.deepEqual(byType("board_swept")[0].cardIds, [a.id]);
  await board.reset();
  assert.equal(byType("board_reset").length, 1);
});

test("scheduler: start/settle recorded; memory defer recorded once per episode", async () => {
  const events = [];
  const { board } = tempBoard(events);
  const a = await board.createCard(card({ title: "A", scope: ["a.txt"] }));
  const b = await board.createCard(card({ title: "B", scope: ["b.txt"] }));
  const runner = {
    async runCard(id) {
      await board.setStatus(id, "running");
      await new Promise((r) => setTimeout(r, 25));
      await board.setStatus(id, "review");
      await board.setStatus(id, "merged");
      return { status: "merged" };
    },
  };
  const scheduler = new CardScheduler({ board, runner, perWorkerBytes: 100, availableBytes: () => 0, onEvent: (e) => events.push(e) });
  const pa = scheduler.enqueue(a.id);
  const pb = scheduler.enqueue(b.id);
  for (let i = 0; i < 20; i++) scheduler.pump();
  await Promise.all([pa, pb]);
  const started = events.filter((e) => e.type === "card_started").map((e) => e.cardId);
  assert.deepEqual(started.sort(), [a.id, b.id].sort());
  const settled = events.filter((e) => e.type === "card_settled");
  assert.deepEqual(settled.map((e) => e.status).sort(), ["merged", "merged"]);
  const deferred = events.filter((e) => e.type === "card_deferred" && e.cardId === b.id);
  assert.equal(deferred.length, 1, `expected one defer event, got ${deferred.length}`);
  assert.equal(deferred[0].reason, "memory");
});

test("attack: a throwing audit tap never breaks board or scheduler", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-throw-"));
  const board = new BoardStore({
    file: path.join(dir, "board.json"),
    onEvent: () => {
      throw new Error("tap boom");
    },
  });
  const a = await board.createCard(card());
  const scheduler = new CardScheduler({
    board,
    runner: {
      async runCard(id) {
        await board.setStatus(id, "running");
        await board.setStatus(id, "review");
        await board.setStatus(id, "merged");
        return { status: "merged" };
      },
    },
    onEvent: () => {
      throw new Error("tap boom");
    },
  });
  const result = await scheduler.enqueue(a.id); // must settle, never throw out of the tap
  assert.equal(result.status, "merged");
  assert.equal(board.getCard(a.id).status, "merged");
});

test("attack: defer reasons distinguish deps and scope waiting", async () => {
  const events = [];
  const { board } = tempBoard(events);
  const a = await board.createCard(card({ title: "A", scope: ["src/"] }));
  const b = await board.createCard(card({ title: "B", scope: ["src/x.js"], deps: [a.id] }));
  const c = await board.createCard(card({ title: "C", scope: ["src/y.js"] }));
  const runner = {
    async runCard(id) {
      await board.setStatus(id, "running");
      await new Promise((r) => setTimeout(r, 30));
      await board.setStatus(id, "review");
      await board.setStatus(id, "merged");
      return { status: "merged" };
    },
  };
  const scheduler = new CardScheduler({ board, runner, availableBytes: () => 1 << 30, onEvent: (e) => events.push(e) });
  const done = Promise.all([scheduler.enqueue(a.id), scheduler.enqueue(b.id), scheduler.enqueue(c.id)]);
  for (let i = 0; i < 10; i++) scheduler.pump();
  await done;
  const deferB = events.filter((e) => e.type === "card_deferred" && e.cardId === b.id).map((e) => e.reason);
  const deferC = events.filter((e) => e.type === "card_deferred" && e.cardId === c.id).map((e) => e.reason);
  assert.deepEqual(deferB, ["deps"]); // B waits for A to merge, exactly one episode
  assert.deepEqual(deferC, ["scope"]); // C waits for A's scope, never for memory
});

test("scheduler: unknown-card settle is recorded", async () => {
  const events = [];
  const { board } = tempBoard(events);
  const scheduler = new CardScheduler({
    board,
    runner: { async runCard() { return { status: "merged" }; } },
    onEvent: (e) => events.push(e),
  });
  await scheduler.enqueue("t999");
  const settled = events.filter((e) => e.type === "card_settled" && e.cardId === "t999");
  assert.equal(settled[0].status, "failed");
});

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

class FakeEngine {
  constructor({ behavior, cwd }) {
    this.behavior = behavior;
    this.cwd = cwd;
    this.listeners = new Set();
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
  async prompt() {
    if (this.behavior.onPrompt) await this.behavior.onPrompt(this.cwd);
    this.emit({ type: "turn_started" });
    this.emit({ type: "text_end", index: 0, text: this.behavior.report || "done" });
    this.emit({ type: "turn_ended" });
    this.emit({ type: "settled", aborted: false });
    return { disposition: "started" };
  }
  async sessionStats() {
    return { tokens: { input: 0, output: 0, total: 0 }, cost: 0 };
  }
  async stop() {}
}

test("runner: run/worker/redteam/merge milestones are recorded", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-runner-"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(repo, "b.txt"), "line-b\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  const events = [];
  const board = new BoardStore({ file: path.join(dir, "board.json"), onEvent: (e) => events.push(e) });
  const runner = new WorkerRunner({
    board,
    repoDir: repo,
    workRoot: path.join(dir, "worktrees"),
    testCommand: ["node", "-e", "process.exit(0)"],
    redTeam: true,
    timeoutMs: 5000,
    onEvent: (e) => events.push(e),
    engineFactory: (opts) =>
      new FakeEngine({
        cwd: opts.cwd,
        behavior: opts.name.startsWith("redteam")
          ? { report: "[]" }
          : { onPrompt: (cwd) => fs.writeFileSync(path.join(cwd, "b.txt"), "worker-b\n"), report: "changed b" },
      }),
  });
  const created = await board.createCard({ title: "Change b", goal: "b changed", scope: ["b.txt"], tier: "fast" });
  const result = await runner.runCard(created.id);
  assert.equal(result.status, "merged");
  const types = events.map((e) => e.type);
  for (const expected of ["worker_run_started", "worker_finished", "redteam_round", "merge_result"]) {
    assert.ok(types.includes(expected), `missing ${expected} in ${types.join(",")}`);
  }
  assert.equal(events.find((e) => e.type === "merge_result").status, "merged");
  assert.equal(events.find((e) => e.type === "redteam_round").findings, 0);
});

test("chat: prompts record their source; engine failures record chat_error", async () => {
  const events = [];
  const engine = {
    listeners: new Set(),
    onEvent(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    },
    async prompt() {
      return { disposition: "started" };
    },
  };
  const service = new ChatService({ engine, onEvent: (e) => events.push(e) });
  await service.prompt("hello director", { source: "board-watcher" });
  engine.prompt = async () => {
    throw new Error("pi died");
  };
  await assert.rejects(() => service.prompt("again"));
  const prompts = events.filter((e) => e.type === "chat_prompt");
  assert.equal(prompts[0].source, "board-watcher");
  assert.equal(prompts[0].chars, "hello director".length);
  assert.equal(prompts[1].source, "user");
  assert.equal(events.find((e) => e.type === "chat_error").message, "pi died");
});

test("bots: send and model change are recorded with the bot id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-bot-"));
  const botDir = path.join(dir, "proj");
  fs.mkdirSync(botDir);
  const bot = { id: "b1", name: "proj", path: botDir };
  const selections = [];
  const store = {
    getBot: () => ({ ...bot }),
    async setSelection(id, sel) {
      selections.push([id, sel]);
      Object.assign(bot, sel.modelId ? { modelProvider: sel.provider, modelId: sel.modelId } : { thinkingLevel: sel.thinkingLevel });
    },
  };
  class BotEngine {
    constructor() {
      this.listeners = new Set();
    }
    onEvent(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }
    emit(event) {
      for (const fn of this.listeners) fn(event);
    }
    async start() {}
    async prompt() {
      this.emit({ type: "text_end", index: 0, text: "bot reply" });
      this.emit({ type: "settled", aborted: false });
      return {};
    }
  }
  const events = [];
  const service = new BotService({
    store,
    allowedRoots: [dir],
    sessionRoot: path.join(dir, "sessions"),
    engineFactory: () => new BotEngine(),
    onEvent: (e) => events.push(e),
  });
  const reply = await service.send("proj", "do the thing");
  assert.equal(reply, "bot reply");
  await service.setBotModel("proj", "prov", "model-x");
  const sent = events.find((e) => e.type === "bot_message_sent");
  assert.equal(sent.botId, "b1");
  assert.equal(sent.chars, "do the thing".length);
  const changed = events.find((e) => e.type === "bot_model_changed");
  assert.deepEqual([changed.botId, changed.provider, changed.modelId], ["b1", "prov", "model-x"]);
  await service.send("proj", "voice note", { source: "voice" });
  const allSent = events.filter((e) => e.type === "bot_message_sent");
  assert.equal(allSent[0].source, "user"); // typed default
  assert.equal(allSent.at(-1).source, "voice");
});
