import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BotStore, BotError } from "../src/bots/bot-store.js";
import { BotService, prepareRepo } from "../src/app/bot-service.js";

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

test("the general director's prompt calls section bots directors of their board slice", () => {
  const main = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /BOARD OWNERSHIP:/);
  assert.match(main, /Section bots are directors, not executors/);
  assert.match(main, /never tell the user that bots have no board/);
});

test("director and bot prompts carry the calm reporting contract", () => {
  const main = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /REPORTING TO THE USER/);
  assert.match(main, /NEVER narrate tool traffic/);
  assert.match(main, /end the turn with NO message/);
  assert.match(main, /never diagnose scheduler\/worker problems with shell commands/);
  assert.match(main, /never offer to bypass the board/);
  const botService = fs.readFileSync(new URL("../src/app/bot-service.js", import.meta.url), "utf8");
  assert.match(botService, /REPORTING:/);
  assert.match(botService, /never narrate tool calls/);
});

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bot-root-"));
}

class FakeEngine {
  constructor(opts) {
    this.opts = opts;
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
  async prompt(text) {
    this.lastPrompt = text;
    this.emit({ type: "text_end", index: 0, text: `heard: ${text}` });
    this.emit({ type: "settled", aborted: false });
    return { disposition: "started" };
  }
  async stop() {}
}

function makeService(root) {
  const engines = [];
  const store = new BotStore({ file: path.join(root, "bots.json") });
  const service = new BotService({
    store,
    allowedRoots: [root],
    sessionRoot: path.join(root, "sessions"),
    engineFactory: (opts) => {
      const engine = new FakeEngine(opts);
      engines.push(engine);
      return engine;
    },
  });
  return { store, service, engines };
}

test("the general bot is listed synthetically, never stored, and cannot be duplicated or messaged as a specialist", async () => {
  const root = tempRoot();
  const generalPath = path.join(root, "harness-home");
  const store = new BotStore({ file: path.join(root, "bots.json") });
  const service = new BotService({
    store,
    allowedRoots: [root],
    sessionRoot: path.join(root, "sessions"),
    general: { name: "general", path: generalPath, identity: "Director of directors." },
    engineFactory: (opts) => new FakeEngine(opts),
  });
  assert.equal(new BotService({
    store, allowedRoots: [root], sessionRoot: path.join(root, "sessions"), engineFactory: (o) => new FakeEngine(o),
  }).listGeneral(), null); // absent unless the composition root offers one

  const general = service.listGeneral();
  assert.equal(general.id, "__general");
  assert.equal(general.name, "general");
  assert.equal(general.path, generalPath);
  assert.equal(general.general, true);
  assert.deepEqual(service.listBots(), []); // the store itself stays specialist-only

  await assert.rejects(() => service.addBot({ name: "dupe", path: generalPath }), /general/);
  await assert.rejects(() => service.send("__general", "hi"), /main chat/);
  await assert.rejects(() => service.transcript("__general"), /main chat/);
  await assert.rejects(() => service.headSha("__general"), /main chat/);
  await assert.rejects(() => service.compactBotSession("__general"), /main chat/);

  const alpha = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  assert.equal(service.listBots().length, 1);
  assert.equal(service.listBots()[0].id, alpha.id);
  assert.equal(service.listGeneral().id, "__general"); // still there alongside specialists
});

class StubEngine {
  constructor(behavior) {
    this.behavior = behavior;
    this.listeners = new Set();
    this.isStreaming = false;
    this.switchedTo = null;
  }
  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(event) {
    for (const fn of [...this.listeners]) fn(event);
  }
  async start() {
    return {};
  }
  async prompt(text) {
    this.emit({ type: "user_message", text });
    this.emit({ type: "text_end", index: 0, text: `heard: ${text}` });
    this.emit({ type: "settled", aborted: false });
    return { disposition: "started" };
  }
  async history() {
    return this.behavior.historyEvents || [];
  }
  async listSessions() {
    return this.behavior.sessions || [];
  }
  async switchSession(file) {
    this.switchedTo = file;
    this.behavior.historyEvents = this.behavior.switchedHistory || [];
    return { cancelled: false };
  }
  async compact() {
    this.compactCalls = (this.compactCalls || 0) + 1;
    if (this.behavior.compactThrows) throw new Error("compact boom");
    const before = this.behavior.statsTokens ?? 0;
    this.behavior.statsTokens = 3000;
    return { tokensBefore: before, estimatedTokensAfter: 3000 };
  }
  selectionSnapshot() {
    return structuredClone(this.selection || { model: null, thinkingLevel: null });
  }
  async setModel(provider, modelId) {
    this.modelCalls = [...(this.modelCalls || []), [provider, modelId]];
    this.selection = { model: { provider, id: modelId }, thinkingLevel: this.selection?.thinkingLevel ?? null };
    return this.selectionSnapshot();
  }
  async setThinkingLevel(level) {
    this.thinkingCalls = [...(this.thinkingCalls || []), level];
    this.selection = { model: this.selection?.model ?? null, thinkingLevel: level };
    return this.selectionSnapshot();
  }
  async stop() {}
}

const hist = (userText, botText) => [
  { type: "user_message", text: userText },
  { type: "turn_started" },
  { type: "text_end", index: 0, text: botText },
  { type: "turn_ended" },
  { type: "settled", aborted: false },
];

function stubService(root, behavior, opts = {}) {
  const store = new BotStore({ file: path.join(root, "bots.json") });
  const engines = new Map();
  const service = new BotService({
    store,
    allowedRoots: [root],
    sessionRoot: path.join(root, "sessions"),
    catalog: opts.catalog || null,
    engineFactory: (opts) => {
      if (!engines.has(opts.name)) {
        const engine = new StubEngine(behavior);
        engine.opts = opts;
        engines.set(opts.name, engine);
      }
      return engines.get(opts.name);
    },
  });
  return { store, service, engineFor: (name) => engines.get(name) };
}

const textsOf = (snapshot) => snapshot.messages.flatMap((m) => m.blocks.filter((b) => b.text).map((b) => b.text));

test("transcript loads the persisted pi history once, so the last chat reopens after a restart", async () => {
  const root = tempRoot();
  const behavior = { historyEvents: hist("hello bot", "hi back") };
  const { service } = stubService(root, behavior);
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  const first = await service.transcript(bot.id);
  assert.deepEqual(textsOf(first), ["hello bot", "hi back"]);
  const second = await service.transcript(bot.id);
  assert.deepEqual(textsOf(second), ["hello bot", "hi back"]); // loaded once, never duplicated
  await assert.rejects(() => service.transcript("nope"), /not found/);
});

test("history loaded after a live exchange replaces it instead of duplicating", async () => {
  const root = tempRoot();
  const behavior = { historyEvents: hist("hello", "heard: hello") };
  const { service } = stubService(root, behavior);
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  await service.send(bot.id, "hello"); // live-applied to the in-memory chat
  const snap = await service.transcript(bot.id); // now pi history loads over it
  assert.equal(textsOf(snap).filter((t) => t === "hello").length, 1);
  assert.equal(textsOf(snap).filter((t) => t === "heard: hello").length, 1);
});

test("bot sessions list from disk and switch replaces the open conversation", async () => {
  const root = tempRoot();
  const behavior = {
    historyEvents: hist("new hello", "new hi"),
    switchedHistory: hist("old hello", "old hi"),
    sessions: [
      { file: "/s/new.jsonl", id: "n", name: "New", messages: 5, mtime: 2 },
      { file: "/s/old.jsonl", id: "o", name: "Old", messages: 3, mtime: 1 },
    ],
  };
  const { service, engineFor } = stubService(root, behavior);
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  const page = await service.listBotSessions(bot.id);
  assert.equal(page.total, 2);
  assert.deepEqual(page.sessions.map((s) => s.file), ["/s/new.jsonl", "/s/old.jsonl"]);
  const limited = await service.listBotSessions(bot.id, 1);
  assert.equal(limited.total, 2);
  assert.deepEqual(limited.sessions.map((s) => s.file), ["/s/new.jsonl"]);

  const switched = await service.switchBotSession(bot.id, "/s/old.jsonl");
  assert.equal(engineFor("alpha").switchedTo, "/s/old.jsonl");
  assert.deepEqual(textsOf(switched.snapshot), ["old hello", "old hi"]);

  engineFor("alpha").isStreaming = true;
  await assert.rejects(() => service.switchBotSession(bot.id, "/s/new.jsonl"), /busy/);
});

test("a hung engine start cannot stall transcript reads or the send queue forever", async () => {
  const root = tempRoot();
  const behavior = { historyEvents: hist("hello bot", "hi back"), hangStart: true };
  const store = new BotStore({ file: path.join(root, "bots.json") });
  const engines = new Map();
  const service = new BotService({
    store,
    allowedRoots: [root],
    sessionRoot: path.join(root, "sessions"),
    historyTimeoutMs: 60,
    engineFactory: (opts) => {
      if (!engines.has(opts.name)) {
        const engine = new StubEngine(behavior);
        const realStart = engine.start.bind(engine);
        engine.start = () => (behavior.hangStart ? new Promise(() => {}) : realStart());
        engines.set(opts.name, engine);
      }
      return engines.get(opts.name);
    },
  });
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  const startedAt = Date.now();
  const during = await service.transcript(bot.id);
  assert.ok(Date.now() - startedAt < 2000, "transcript must not wait on a hung pi");
  assert.equal(during.messages.length, 0); // live snapshot, history not yet loaded
  behavior.hangStart = false; // pi recovers
  const after = await service.transcript(bot.id);
  assert.deepEqual(textsOf(after), ["hello bot", "hi back"]);
});

test("concurrent transcript reads share one history load", async () => {
  const root = tempRoot();
  let starts = 0;
  const behavior = { historyEvents: hist("hello bot", "hi back") };
  const store = new BotStore({ file: path.join(root, "bots.json") });
  const engines = new Map();
  const service = new BotService({
    store,
    allowedRoots: [root],
    sessionRoot: path.join(root, "sessions"),
    engineFactory: (opts) => {
      if (!engines.has(opts.name)) {
        const engine = new StubEngine(behavior);
        const realStart = engine.start.bind(engine);
        engine.start = async () => {
          starts += 1;
          await new Promise((r) => setTimeout(r, 30));
          return realStart();
        };
        engines.set(opts.name, engine);
      }
      return engines.get(opts.name);
    },
  });
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  const [a, b] = await Promise.all([service.transcript(bot.id), service.transcript(bot.id)]);
  assert.deepEqual(textsOf(a), ["hello bot", "hi back"]);
  assert.deepEqual(textsOf(b), ["hello bot", "hi back"]);
  assert.equal(starts, 1); // one load served both reads
});

test("a cancelled session switch keeps the current conversation and transcript", async () => {
  const root = tempRoot();
  const behavior = { historyEvents: hist("current hello", "current hi"), cancelSwitch: true };
  const { service, engineFor } = stubService(root, behavior);
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  await service.listBotSessions(bot.id); // creates the engine stub
  engineFor("alpha").switchSession = async () => ({ cancelled: true });
  const result = await service.switchBotSession(bot.id, "/s/elsewhere.jsonl");
  assert.equal(result.cancelled, true);
  assert.deepEqual(textsOf(result.snapshot), ["current hello", "current hi"]);
});

test("compactBotSession summarizes in place, display resets like a fresh chat, busy refused, failure survives", async () => {
  const root = tempRoot();
  const behavior = { historyEvents: hist("old hello", "old hi"), statsTokens: 250_000 };
  const { service, engineFor } = stubService(root, behavior);
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  assert.deepEqual(textsOf(await service.transcript(bot.id)), ["old hello", "old hi"]);

  const done = await service.compactBotSession(bot.id);
  assert.equal(done.compacted, true);
  assert.equal(engineFor("alpha").compactCalls, 1);
  const texts = textsOf(done.snapshot);
  // appearance: like a fresh chat — pre-compact messages leave the view,
  // while the pi session itself continues (compact, never newSession).
  assert.ok(!texts.includes("old hello") && !texts.includes("old hi"), texts.join("|"));
  assert.ok(texts.some((t) => /compacted: 250000 → ~3000 tokens/.test(t)), texts.join("|"));
  assert.deepEqual(textsOf(await service.transcript(bot.id)), texts); // polls keep the fresh look

  // busy bot refuses (like a session switch)
  engineFor("alpha").isStreaming = true;
  await assert.rejects(() => service.compactBotSession(bot.id), /busy/);
  engineFor("alpha").isStreaming = false;

  // a failed compact appends a warning, propagates, and leaves the chain alive
  behavior.compactThrows = true;
  await assert.rejects(() => service.compactBotSession(bot.id), /compact boom/);
  const after = textsOf(await service.transcript(bot.id));
  assert.ok(after.some((t) => /compact skipped: compact boom/.test(t)), after.join("|"));
  behavior.compactThrows = false;
  behavior.statsTokens = 250_000;
  assert.equal(await service.send(bot.id, "still here"), "heard: still here");
});

test("per-bot model/thinking selection persists on the record and reaches the engine factory", async () => {
  const root = tempRoot();
  const store = new BotStore({ file: path.join(root, "bots.json") });
  const bot = await store.createBot({ name: "alpha", path: path.join(root, "alpha") });
  await store.setSelection(bot.id, { provider: "openrouter", modelId: "some/free-model", thinkingLevel: "high" });
  const reloaded = new BotStore({ file: path.join(root, "bots.json") });
  await reloaded.load();
  const again = reloaded.getBot(bot.id);
  assert.equal(again.modelProvider, "openrouter");
  assert.equal(again.modelId, "some/free-model");
  assert.equal(again.thinkingLevel, "high");
  await assert.rejects(() => store.setSelection("nope", { provider: "x" }), /bot not found/);
});

test("optionsForBot serves the catalog with the stored selection; setBotModel applies live and persists", async () => {
  const root = tempRoot();
  const catalog = async () => ({ models: [{ provider: "router", id: "auto", name: "Auto" }, { provider: "openrouter", id: "some/free-model" }], levels: ["off", "high"] });
  const behavior = {};
  const { service, engineFor } = stubService(root, behavior, { catalog });
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });

  const before = await service.optionsForBot(bot.id);
  assert.equal(before.models.length, 2);
  assert.deepEqual(before.selection, { model: null, thinkingLevel: null });

  // cold bot: selection persists and is handed to the engine factory
  await service.setBotModel(bot.id, "openrouter", "some/free-model");
  await service.setBotThinking(bot.id, "high");
  const factoryOpts = [];
  const bot2engine = service.engineFor(service.store.getBot(bot.id));
  assert.ok(bot2engine); // engine created with stored selection (factory opts checked via StubEngine opts)
  assert.equal(engineFor("alpha").opts.model, "openrouter/some/free-model");
  assert.equal(engineFor("alpha").opts.thinking, "high");

  const after = await service.optionsForBot(bot.id);
  assert.deepEqual(after.selection.model, { provider: "openrouter", id: "some/free-model" });
  assert.equal(after.selection.thinkingLevel, "high");

  // live engine: setModel goes straight to pi and persists
  await service.setBotModel(bot.id, "router", "auto");
  assert.deepEqual(engineFor("alpha").modelCalls.at(-1), ["router", "auto"]);
  assert.equal(service.store.getBot(bot.id).modelId, "auto");
});

test("transcript reads return live progress without queueing behind an in-flight exchange", async () => {
  const root = tempRoot();
  const behavior = { historyEvents: hist("hello bot", "hi back") };
  const { service, engineFor } = stubService(root, behavior);
  const bot = await service.addBot({ name: "alpha", path: path.join(root, "alpha") });
  await service.transcript(bot.id); // history loaded: fast path from here on
  await service.listBotSessions(bot.id); // ensure the stub engine exists
  const engine = engineFor("alpha");
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  engine.prompt = async (text) => {
    engine.emit({ type: "user_message", text });
    engine.emit({ type: "text_delta", index: 0, text: "partial…" });
    await gate;
    engine.emit({ type: "text_end", index: 0, text: "full reply" });
    engine.emit({ type: "settled", aborted: false });
    return { disposition: "started" };
  };
  const sending = service.send(bot.id, "new question");
  try {
    await new Promise((r) => setTimeout(r, 50)); // let the exchange get in flight
    const snap = await Promise.race([
      service.transcript(bot.id),
      new Promise((_, reject) => setTimeout(() => reject(new Error("transcript blocked behind exchange")), 1000)),
    ]);
    const texts = textsOf(snap);
    assert.ok(texts.includes("new question"), `live user message missing: ${texts}`);
    assert.ok(texts.some((t) => t.includes("partial")), `live partial missing: ${texts}`);
  } finally {
    release();
    await sending;
  }
});

test("a bot for a monorepo section records the repo root and is told scopes are repo-relative", async () => {
  const root = tempRoot();
  const mono = path.join(root, "mono");
  fs.mkdirSync(path.join(mono, "src", "lms"), { recursive: true });
  git(mono, ["init", "-q", "-b", "main"]);
  git(mono, ["config", "user.email", "t@example.com"]);
  git(mono, ["config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(mono, "src", "lms", "a.txt"), "lms\n");
  git(mono, ["add", "."]);
  git(mono, ["commit", "-qm", "base"]);
  const { service, engines } = makeService(root);

  const section = path.join(mono, "src", "lms");
  const bot = await service.addBot({ name: "abcezam/lms", path: section, identity: "You own the LMS section." });
  assert.equal(bot.path, section);
  assert.equal(fs.realpathSync(bot.root), fs.realpathSync(mono)); // repo root, not the section folder
  assert.equal(fs.existsSync(path.join(section, ".git")), false); // no nested repo spawned

  await service.send(bot.id, "hello");
  assert.equal(engines.length, 1);
  assert.equal(engines[0].opts.cwd, section); // chat happens in the section folder
  assert.match(engines[0].opts.appendSystemPrompt, /relative to the repo root/);
  assert.match(engines[0].opts.appendSystemPrompt, /SECTION BOT/); // the bot knows the term applies to it, in English or Persian
  assert.match(engines[0].opts.appendSystemPrompt, /src\/lms\//);

  // legacy records without a stored root resolve dynamically
  const legacy = { id: "b9", name: "legacy", path: section, identity: "" };
  assert.equal(fs.realpathSync(await service.repoRootFor(legacy)), fs.realpathSync(mono));
  assert.equal(await service.repoRootFor({ path: mono }), mono);
});

test("adding a bot to a fresh path inits git, commits a HEAD, and keeps identity", async () => {
  const root = tempRoot();
  const { service, engines } = makeService(root);
  const dir = path.join(root, "alpha");
  const bot = await service.addBot({ name: "alpha", path: dir, identity: "You maintain alpha." });
  assert.equal(bot.name, "alpha");
  assert.equal(bot.identity, "You maintain alpha.");
  assert.ok(git(dir, ["rev-parse", "--git-dir"]));
  assert.ok(git(dir, ["rev-parse", "HEAD"])); // initial commit exists -> board can run
  await service.send(bot.id, "hello");
  assert.equal(engines.length, 1);
  assert.equal(engines[0].opts.appendSystemPrompt, "You maintain alpha.");
  assert.equal(engines[0].opts.cwd, dir);
});

test("adding a bot to an existing non-git folder snapshots its files, skipping secrets", async () => {
  const root = tempRoot();
  const { service } = makeService(root);
  const dir = path.join(root, "legacy");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "keep.txt"), "keep\n");
  fs.writeFileSync(path.join(dir, ".env"), "SECRET=1\n");
  const bot = await service.addBot({ name: "legacy", path: dir });
  const tracked = git(dir, ["ls-files"]).split("\n");
  assert.ok(tracked.includes("keep.txt"));
  assert.ok(!tracked.includes(".env"), ".env must not be committed");
  assert.equal(bot.path, dir);
});

test("paths outside the allowed roots and symlink escapes are refused", async () => {
  const root = tempRoot();
  const { service } = makeService(root);
  await assert.rejects(() => service.addBot({ name: "x", path: "/etc/x" }), /allowed|outside/i);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
  fs.symlinkSync(outside, path.join(root, "escape"), "dir");
  await assert.rejects(() => service.addBot({ name: "y", path: path.join(root, "escape", "sub") }), /allowed|outside/i);
});

test("duplicate name or path is refused; bots persist across reload", async () => {
  const root = tempRoot();
  const { service, store } = makeService(root);
  const a = await service.addBot({ name: "a", path: path.join(root, "a") });
  await assert.rejects(() => service.addBot({ name: "a", path: path.join(root, "b") }), /name/);
  await assert.rejects(() => service.addBot({ name: "b", path: a.path }), /path/);
  const reloaded = new BotStore({ file: store.file });
  await reloaded.load();
  assert.equal(reloaded.listBots().length, 1);
  assert.ok(new BotError("x") instanceof Error);
});

test("send to an unknown bot fails clearly, send returns the bot's last text", async () => {
  const root = tempRoot();
  const { service } = makeService(root);
  await assert.rejects(() => service.send("nope", "hi"), /not found/);
  const bot = await service.addBot({ name: "a", path: path.join(root, "a") });
  const reply = await service.send(bot.id, "explain yourself");
  assert.equal(reply, "heard: explain yourself");
});

test("a bot without explicit identity gets a director-of-its-repo default", async () => {
  const root = tempRoot();
  const { service, engines } = makeService(root);
  const bot = await service.addBot({ name: "zeta", path: path.join(root, "zeta") });
  assert.match(bot.identity, /zeta/);
  assert.match(bot.identity, /director/i);
  await service.send(bot.id, "hi");
  assert.equal(engines[0].opts.botId, bot.id);
});

test("concurrent sends to one bot are serialized and replies do not cross", async () => {
  const root = tempRoot();
  const slow = {
    listeners: new Set(),
    onEvent(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    },
    emit(e) {
      for (const fn of this.listeners) fn(e);
    },
    async start() {
      return {};
    },
    async prompt(text) {
      await new Promise((r) => setTimeout(r, 30));
      this.emit({ type: "text_end", index: 0, text: `re:${text}` });
      this.emit({ type: "settled", aborted: false });
      return { disposition: "started" };
    },
    async stop() {},
  };
  const store = new BotStore({ file: path.join(root, "bots.json") });
  const service = new BotService({
    store,
    allowedRoots: [root],
    sessionRoot: path.join(root, "sessions"),
    engineFactory: () => slow,
  });
  const bot = await service.addBot({ name: "a", path: path.join(root, "a") });
  const [r1, r2] = await Promise.all([service.send(bot.id, "one"), service.send(bot.id, "two")]);
  assert.equal(r1, "re:one");
  assert.equal(r2, "re:two");
});

test("a bot's transcript accumulates what it said", async () => {
  const root = tempRoot();
  const { service } = makeService(root);
  const bot = await service.addBot({ name: "a", path: path.join(root, "a") });
  await service.send(bot.id, "hello");
  const snap = await service.transcript(bot.id);
  const texts = snap.messages.flatMap((m) => m.blocks.map((b) => b.text));
  assert.ok(texts.some((t) => t.includes("heard: hello")), `transcript texts: ${texts}`);
});

test("send to a bot whose folder was deleted fails immediately with a clear error", async () => {
  const root = tempRoot();
  const { service } = makeService(root);
  const bot = await service.addBot({ name: "gone", path: path.join(root, "gone") });
  fs.rmSync(bot.path, { recursive: true, force: true });
  await assert.rejects(() => service.send(bot.id, "hi"), /folder|path|missing|exist/i);
});

test("adding a bot at a path that is a file fails clearly and registers nothing", async () => {
  const root = tempRoot();
  const { service, store } = makeService(root);
  const filePath = path.join(root, "afile");
  fs.writeFileSync(filePath, "not a dir\n");
  await assert.rejects(() => service.addBot({ name: "f", path: filePath }), /not a directory/i);
  assert.equal(store.listBots().length, 0);
});

test("a bot cannot claim the allowed root itself or any ancestor of harness data", async () => {
  const root = tempRoot();
  const { service } = makeService(root);
  await assert.rejects(() => service.addBot({ name: "r", path: root }), /ancestor|contains|root/i);
  await assert.rejects(() => service.addBot({ name: "s", path: path.join(root, "sessions") }), /ancestor|contains|root/i);
});

test("a bot path with spaces and unicode works end to end", async () => {
  const root = tempRoot();
  const { service } = makeService(root);
  const bot = await service.addBot({ name: "spaced", path: path.join(root, "my bot 🔥") });
  assert.ok(fs.existsSync(path.join(bot.path, ".git")));
  const reply = await service.send(bot.id, "hi");
  assert.match(reply, /heard: hi/);
});

test("prepareRepo on an existing repo is a no-op", async () => {
  const root = tempRoot();
  const dir = path.join(root, "repo");
  fs.mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@e.c"]);
  git(dir, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(dir, "f.txt"), "f\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "one"]);
  const headBefore = git(dir, ["rev-parse", "HEAD"]);
  const res = await prepareRepo(dir, "repo");
  assert.equal(res.initialized, false);
  assert.equal(git(dir, ["rev-parse", "HEAD"]), headBefore);
});
