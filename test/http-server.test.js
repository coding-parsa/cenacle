import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHttpServer } from "../src/adapters/http-server.js";
import { PromptRejected } from "../src/app/chat-service.js";
import { AuditLog } from "../src/board/audit-log.js";
import { BoardStore } from "../src/board/board-store.js";
import { CardScheduler } from "../src/board/scheduler.js";
import { VoiceModeStore } from "../src/app/voice-mode.js";

function fakeService() {
  const subs = new Set();
  const service = {
    prompts: [],
    steered: [],
    clears: 0,
    news: 0,
    threshold: null,
    aborts: 0,
    model: null,
    thinking: null,
    subscribers: () => subs.size,
    snapshot: () => ({ status: "idle", messages: [], queue: { steering: [], followUp: [] } }),
    async options() {
      return { models: [{ provider: "fake", id: "one" }], levels: ["off", "high"], selection: null };
    },
    async setModel(provider, modelId) {
      service.model = { provider, modelId };
      return { model: { provider, id: modelId }, thinkingLevel: "off" };
    },
    async setThinking(level) {
      service.thinking = level;
      return { model: null, thinkingLevel: level };
    },
    async prompt(text, opts) {
      service.prompts.push(text);
      service.promptOpts = opts;
      return { disposition: "started" };
    },
    async steer(text) {
      service.steered.push(text);
      return { disposition: "queued" };
    },
    async clearQueue() {
      service.clears += 1;
      return { steering: ["a"], followUp: [] };
    },
    setCompactionThreshold(n) {
      service.threshold = n;
    },
    async newSession() {
      service.news += 1;
      return { cancelled: false };
    },
    compactions: 0,
    compactBusy: false,
    async compactNow() {
      if (service.compactBusy) throw new Error("agent is busy — wait for the current reply before compacting");
      service.compactions += 1;
      return { tokensBefore: 100, estimatedTokensAfter: 5 };
    },
    listSessions() {
      return [{ file: "/tmp/s/a.jsonl", id: "a", name: "Alpha", messages: 2, mtime: 1 }];
    },
    async switchSession(file) {
      service.switchedTo = file;
      return { cancelled: false };
    },
    async abort() {
      service.aborts += 1;
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    emit(event) {
      for (const fn of subs) fn(event);
    },
  };
  return service;
}

function webRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pidesk-web-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><div id=\"app\"></div>");
  fs.writeFileSync(path.join(dir, "app.js"), "console.log(1)");
  return dir;
}

async function makeServer(service = fakeService(), options = {}) {
  const server = createHttpServer({ service, webRoot: webRoot(), port: 0, ...options });
  await server.start();
  return { server, service, url: server.url };
}

test("run endpoint reports the real disposition: blocked dep is refused, unmet dep waits", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pidesk-runstate-"));
  const board = new BoardStore({ file: path.join(dir, "board.json") });
  const dead = await board.createCard({ title: "Dead", goal: "g", scope: ["d.txt"] });
  await board.setStatus(dead.id, "blocked", { failReason: "dirty base" });
  const child = await board.createCard({ title: "Child", goal: "g", scope: ["c.txt"], deps: [dead.id] });
  const pending = await board.createCard({ title: "Pending", goal: "g", scope: ["p.txt"] });
  const waiter = await board.createCard({ title: "Waiter", goal: "g", scope: ["w.txt"], deps: [pending.id] });
  const free = await board.createCard({ title: "Free", goal: "g", scope: ["f.txt"] });
  const scheduler = new CardScheduler({
    board,
    availableBytes: () => 1 << 30,
    runner: {
      async runCard(id) {
        await board.setStatus(id, "running");
        await new Promise((r) => setTimeout(r, 20));
        await board.setStatus(id, "review");
        await board.setStatus(id, "merged");
        return { status: "merged" };
      },
    },
  });
  const { server, url } = await makeServer(fakeService(), {
    board,
    scheduler,
    runner: { runCard: (id) => scheduler.enqueue(id) },
  });
  const refused = await fetch(`${url}/api/board/cards/${child.id}/run`, { method: "POST" });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, new RegExp(`cannot start: dependency ${dead.id} is blocked`));
  const waiting = await fetch(`${url}/api/board/cards/${waiter.id}/run`, { method: "POST" });
  assert.equal(waiting.status, 202);
  const waitingBody = await waiting.json();
  assert.equal(waitingBody.state, "waiting-deps");
  assert.match(waitingBody.reason, new RegExp(pending.id));
  const started = await fetch(`${url}/api/board/cards/${free.id}/run`, { method: "POST" });
  assert.equal(started.status, 202);
  assert.equal((await started.json()).state, "running");
  for (let i = 0; i < 100 && board.getCard(free.id).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(board.getCard(free.id).status, "merged");
  await server.stop();
});

test("/api/tts validates input, is 501 without a synthesizer, and streams wav when one is injected", async () => {
  // Background (probed live 2026-12-12): Chrome on Linux has no Persian
  // speechSynthesis voice at all (only remote non-fa voices), so the
  // browser adapter falls back to this endpoint for a server voice.
  const post = (url, body) =>
    fetch(`${url}/api/tts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const noTts = await makeServer();
  try {
    assert.equal((await post(noTts.url, { text: "سلام", lang: "fa" })).status, 501);
  } finally {
    await noTts.server.stop();
  }

  const calls = [];
  const wav = Buffer.from("RIFF....WAVE");
  const { server, url } = await makeServer(fakeService(), {
    ttsSpeak: async (text, lang) => {
      calls.push([text, lang]);
      return { buf: wav, contentType: "audio/wav" };
    },
  });
  try {
    assert.equal((await fetch(`${url}/api/tts`)).status, 405);
    assert.equal((await post(url, { text: "", lang: "fa" })).status, 400);
    assert.equal((await post(url, { text: "x".repeat(2001), lang: "fa" })).status, 400);
    assert.equal((await post(url, { text: "سلام", lang: "de" })).status, 400);
    assert.equal((await post(url, { text: 42, lang: "fa" })).status, 400);
    const ok = await post(url, { text: "سلام دنیا", lang: "fa" });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") || "", /^audio\/wav/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), wav);
    assert.deepEqual(calls, [["سلام دنیا", "fa"]]);
  } finally {
    await server.stop();
  }

  const nullTts = await makeServer(fakeService(), { ttsSpeak: async () => null });
  try {
    assert.equal((await post(nullTts.url, { text: "سلام", lang: "fa" })).status, 501);
  } finally {
    await nullTts.server.stop();
  }

  const mp3 = Buffer.from("ID3....fake-mp3");
  const mp3Server = await makeServer(fakeService(), { ttsSpeak: async () => ({ buf: mp3, contentType: "audio/mpeg" }) });
  try {
    const ok = await post(mp3Server.url, { text: "سلام", lang: "fa" });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") || "", /^audio\/mpeg/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), mp3);
  } finally {
    await mp3Server.server.stop();
  }
});

test("/api/stt validates wav+lang, is 501 without a transcriber, and answers {text} when one is injected", async () => {
  // Input fallback for browsers with no working SpeechRecognition
  // (Firefox has none, Brave's dies network-dead, some Safaris reject
  // the language): the client records WAV segments and posts them here.
  const wav = Buffer.from("RIFF....WAVE");
  const postStt = (url, body, lang = "fa", type = "audio/wav") =>
    fetch(`${url}/api/stt?lang=${lang}`, { method: "POST", headers: { "content-type": type }, body });
  const noStt = await makeServer();
  try {
    assert.equal((await postStt(noStt.url, wav)).status, 501);
  } finally {
    await noStt.server.stop();
  }

  const calls = [];
  const { server, url } = await makeServer(fakeService(), {
    sttTranscribe: async (buf, lang) => {
      calls.push([buf.toString(), lang]);
      return "سلام دنیا";
    },
  });
  try {
    assert.equal((await fetch(`${url}/api/stt?lang=fa`)).status, 405);
    assert.equal((await postStt(url, wav, "de")).status, 400);
    assert.equal((await postStt(url, wav, "fa", "application/json")).status, 400);
    assert.equal((await postStt(url, Buffer.alloc(0))).status, 400);
    const ok = await postStt(url, wav, "fa");
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { text: "سلام دنیا" });
    assert.deepEqual(calls, [["RIFF....WAVE", "fa"]]);
  } finally {
    await server.stop();
  }

  const nullStt = await makeServer(fakeService(), { sttTranscribe: async () => null });
  try {
    assert.equal((await postStt(nullStt.url, wav)).status, 501);
  } finally {
    await nullStt.server.stop();
  }
});

test("voice-mode endpoints validate and persist; prompt/bot-send carry source", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pidesk-voice-"));
  const voiceMode = new VoiceModeStore({ file: path.join(dir, "voice-mode.json") });
  const audit = new AuditLog({ dir: path.join(dir, "audit") });
  const sentToBot = [];
  const fakeBots = {
    listBots: () => [],
    async send(id, message, opts) {
      sentToBot.push([id, message, opts]);
      return "bot reply";
    },
  };
  const { server, service, url } = await makeServer(fakeService(), { voiceMode, bots: fakeBots, audit });
  const json = { "content-type": "application/json" };
  const get0 = await (await fetch(`${url}/api/voice-mode`)).json();
  assert.deepEqual(get0, { on: false, lang: "fa" });
  const set = await fetch(`${url}/api/voice-mode`, { method: "POST", headers: json, body: JSON.stringify({ on: true, lang: "en" }) });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { on: true, lang: "en" });
  assert.deepEqual(voiceMode.get(), { on: true, lang: "en" });
  const auditEvents = (await audit.read({ type: "voice_mode_changed" })).events;
  assert.equal(auditEvents.length, 1);
  assert.deepEqual([auditEvents[0].on, auditEvents[0].lang], [true, "en"]);
  for (const bad of [{ on: "yes" }, { on: true, lang: "de" }, {}]) {
    const res = await fetch(`${url}/api/voice-mode`, { method: "POST", headers: json, body: JSON.stringify(bad) });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  const prompted = await fetch(`${url}/api/prompt`, { method: "POST", headers: json, body: JSON.stringify({ message: "hi", source: "voice" }) });
  assert.equal(prompted.status, 200);
  assert.equal(service.promptOpts.source, "voice");
  const badSource = await fetch(`${url}/api/prompt`, { method: "POST", headers: json, body: JSON.stringify({ message: "hi", source: "bogus" }) });
  assert.equal(badSource.status, 400);
  const botSent = await fetch(`${url}/api/bots/alpha/send`, { method: "POST", headers: json, body: JSON.stringify({ message: "yo", source: "voice" }) });
  assert.equal(botSent.status, 200);
  assert.equal(sentToBot[0][2].source, "voice");
  const badBotSource = await fetch(`${url}/api/bots/alpha/send`, { method: "POST", headers: json, body: JSON.stringify({ message: "yo", source: "bogus" }) });
  assert.equal(badBotSource.status, 400);
  await server.stop();

  const bare = await makeServer(fakeService(), {});
  assert.deepEqual(await (await fetch(`${bare.url}/api/voice-mode`)).json(), { on: false, lang: "fa" });
  const noStore = await fetch(`${bare.url}/api/voice-mode`, { method: "POST", headers: json, body: JSON.stringify({ on: true }) });
  assert.equal(noStore.status, 404);
  await bare.server.stop();
});

test("audit endpoint serves newest-first events with filters; bad params are 400", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pidesk-audit-"));
  const audit = new AuditLog({ dir });
  await audit.record({ actor: "board", type: "card_created", cardId: "t1", title: "One" });
  await audit.record({ actor: "scheduler", type: "card_started", cardId: "t1" });
  await audit.record({ actor: "board", type: "card_created", cardId: "t2", title: "Two" });
  const { server, url } = await makeServer(fakeService(), { audit });
  const all = await (await fetch(`${url}/api/audit`)).json();
  assert.deepEqual(all.events.map((e) => e.type), ["card_created", "card_started", "card_created"]);
  const filtered = await (await fetch(`${url}/api/audit?cardId=t1`)).json();
  assert.deepEqual(filtered.events.map((e) => e.type), ["card_started", "card_created"]);
  const byActor = await (await fetch(`${url}/api/audit?actor=scheduler`)).json();
  assert.deepEqual(byActor.events.map((e) => e.cardId), ["t1"]);
  for (const bad of ["limit=abc", "limit=0", "limit=201", "since=not-a-date"]) {
    const res = await fetch(`${url}/api/audit?${bad}`);
    assert.equal(res.status, 400, bad);
  }
  await server.stop();
});

test("audit endpoint without a wired log answers empty, not an error", async () => {
  const { server, url } = await makeServer();
  const res = await fetch(`${url}/api/audit`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).events, []);
  await server.stop();
});

test("health and state answer json", async () => {
  const { server, url } = await makeServer();
  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, status: "idle" });
  const state = await fetch(`${url}/api/state`);
  assert.equal((await state.json()).status, "idle");
  await server.stop();
});

test("prompt and abort reach the service", async () => {
  const { server, service, url } = await makeServer();
  const prompt = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hello" }),
  });
  assert.equal(prompt.status, 200);
  assert.deepEqual(await prompt.json(), { ok: true, disposition: "started" });
  assert.deepEqual(service.prompts, ["hello"]);
  const abort = await fetch(`${url}/api/abort`, { method: "POST" });
  assert.equal(abort.status, 200);
  assert.equal(service.aborts, 1);
  await server.stop();
});

test("steer and clear-queue reach the service", async () => {
  const { server, service, url } = await makeServer();
  const steer = await fetch(`${url}/api/steer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "turn left" }),
  });
  assert.equal(steer.status, 200);
  assert.deepEqual(service.steered, ["turn left"]);
  const empty = await fetch(`${url}/api/steer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "  " }),
  });
  assert.equal(empty.status, 400);
  const cleared = await fetch(`${url}/api/clear-queue`, { method: "POST" });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { ok: true, cleared: { steering: ["a"], followUp: [] } });
  assert.equal(service.clears, 1);
  await server.stop();
});

test("new-session reaches the service", async () => {
  const { server, service, url } = await makeServer();
  const response = await fetch(`${url}/api/new-session`, { method: "POST" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, cancelled: false });
  assert.equal(service.news, 1);
  await server.stop();
});

test("compaction threshold is settable and validated", async () => {
  const { server, service, url } = await makeServer();
  const json = { "content-type": "application/json" };
  const bad = await fetch(`${url}/api/compaction-threshold`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ thresholdTokens: -5 }),
  });
  assert.equal(bad.status, 400);
  await bad.text();
  const good = await fetch(`${url}/api/compaction-threshold`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ thresholdTokens: 50000 }),
  });
  assert.equal(good.status, 200);
  assert.equal(service.threshold, 50000);
  const off = await fetch(`${url}/api/compaction-threshold`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ thresholdTokens: null }),
  });
  assert.equal(off.status, 200);
  assert.equal(service.threshold, null);
  await server.stop();
});

test("board endpoints list, create and run cards", async () => {
  const cards = [];
  const fakeBoard = {
    listCards: () => structuredClone(cards),
    async setStatus(id, status, fields = {}) {
      const card = cards.find((c) => c.id === id);
      if (!card) throw new Error(`card not found: ${id}`);
      if (card.status === "merged" && status === "queued") throw new Error(`illegal transition for ${id}: merged -> queued`);
      Object.assign(card, fields, { status });
      return structuredClone(card);
    },
    async createCard(input) {
      if (!input.title) throw new Error("card title is required");
      const card = { id: `t${cards.length + 1}`, status: "queued", branch: null, failReason: null, type: "task", tier: "standard", scope: [], ...input };
      cards.push(card);
      return structuredClone(card);
    },
  };
  const ran = [];
  const fakeRunner = { async runCard(id) { ran.push(id); return { status: "merged" }; } };
  const { server, url } = await makeServer(fakeService(), { board: fakeBoard, runner: fakeRunner, getBaseSha: () => "abc123" });
  const json = { "content-type": "application/json" };

  let res = await fetch(`${url}/api/board`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).cards, []);

  res = await fetch(`${url}/api/board/cards`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ title: "T", goal: "G", scope: ["a.txt"] }),
  });
  assert.equal(res.status, 201);
  const created = (await res.json()).card;
  assert.equal(created.baseSha, "abc123");

  res = await fetch(`${url}/api/board/cards`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ title: "" }),
  });
  assert.equal(res.status, 400);
  await res.text();

  res = await fetch(`${url}/api/board/cards/${created.id}/run`, { method: "POST" });
  assert.equal(res.status, 202);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(ran, [created.id]);

  cards[0].status = "blocked";
  const requeued = await fetch(`${url}/api/board/cards/${created.id}/requeue`, { method: "POST" });
  assert.equal(requeued.status, 200);
  assert.equal((await requeued.json()).card.status, "queued");
  cards[0].status = "merged";
  const illegal = await fetch(`${url}/api/board/cards/${created.id}/requeue`, { method: "POST" });
  assert.equal(illegal.status, 400);
  await illegal.text();
  await server.stop();
});

test("card activity endpoint serves the worker transcript and validates ids", async () => {
  const cards = [{ id: "t1", status: "running" }];
  let askedFor = null;
  const { server, url } = await makeServer(fakeService(), {
    board: { listCards: () => structuredClone(cards) },
    onCardActivity: async (id) => {
      askedFor = id;
      return { cardId: id, turns: 3, tools: 2, sessions: [{ id: 1, role: "worker", turns: 3, tools: 2, messages: [] }] };
    },
  });
  const ok = await fetch(`${url}/api/board/cards/t1/activity`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.turns, 3);
  assert.equal(body.sessions[0].role, "worker");
  assert.equal(askedFor, "t1");

  assert.equal((await fetch(`${url}/api/board/cards/t404/activity`)).status, 404);
  assert.equal((await fetch(`${url}/api/board/cards/%E0%A4%A/activity`)).status, 400); // malformed id never reaches the provider
  const wrong = await fetch(`${url}/api/board/cards/t1/activity`, { method: "POST" });
  assert.equal(wrong.status, 405);
  await wrong.text();
  assert.equal((await fetch(`${url}/api/board/cards/t1/activity`, { method: "HEAD" })).status, 405);
  assert.equal((await fetch(`${url}/api/board/cards/t1%2F..%2Fboard/activity`)).status, 404); // encoded traversal never matches a card
  assert.equal((await fetch(`${url}/api/board/cards/t1/activity/`)).status, 404); // trailing slash is a different (unknown) route
  assert.equal((await fetch(`${url}/api/board/cards/t1/activity?probe=1`)).status, 200); // query string is not part of the route
  await server.stop();

  const bare = await makeServer(fakeService(), { board: { listCards: () => structuredClone(cards) } });
  assert.equal((await fetch(`${bare.url}/api/board/cards/t1/activity`)).status, 404); // no provider wired
  await bare.server.stop();
});

test("running a missing card is 404 and a busy runner is 409", async () => {
  const cards = [];
  const fakeBoard = {
    listCards: () => structuredClone(cards),
    async createCard(input) {
      const card = { id: "t1", status: "queued", ...input };
      cards.push(card);
      return structuredClone(card);
    },
  };
  const fakeRunner = {
    busy: false,
    isBusy: () => fakeRunner.busy,
    async runCard() {
      return { status: "merged" };
    },
  };
  const { server, url } = await makeServer(fakeService(), { board: fakeBoard, runner: fakeRunner });
  const missing = await fetch(`${url}/api/board/cards/t404/run`, { method: "POST" });
  assert.equal(missing.status, 404);
  await missing.text();
  await fakeBoard.createCard({ title: "T" });
  fakeRunner.busy = true;
  const busy = await fetch(`${url}/api/board/cards/t1/run`, { method: "POST" });
  assert.equal(busy.status, 202); // scheduler queues instead of refusing
  await busy.text();
  cards[0].status = "running"; // auto-started already: explicit run joins it, not refused
  const again = await fetch(`${url}/api/board/cards/t1/run`, { method: "POST" });
  assert.equal(again.status, 202);
  await again.text();
  cards[0].status = "merged";
  const done = await fetch(`${url}/api/board/cards/t1/run`, { method: "POST" });
  assert.equal(done.status, 409);
  await done.text();
  const malformed = await fetch(`${url}/api/board/cards/%E0%A4%A/run`, { method: "POST" });
  assert.equal(malformed.status, 400);
  await malformed.text();
  const badDep = await fetch(`${url}/api/board/cards`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "X", goal: "g", scope: ["a.txt"], deps: ["t404"] }),
  });
  // the fake board does not validate deps; the real BoardStore does (400 there)
  assert.equal(badDep.status, 201);
  await server.stop();
});

test("bots endpoints create, list and message (POST must not 405)", async () => {
  const fakeBots = {
    added: [],
    listBots: () => [{ id: "b1", name: "alpha", path: "/tmp/alpha", identity: "keeper" }],
    async addBot(body) {
      fakeBots.added.push(body);
      return { id: "b1", name: body.name, path: body.path, identity: body.identity || "" };
    },
    async send(id, message) {
      return `heard ${id}: ${message}`;
    },
  };
  const { server, url } = await makeServer(fakeService(), { bots: fakeBots });
  const json = { "content-type": "application/json" };
  const created = await fetch(`${url}/api/bots`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ name: "alpha", path: "/tmp/alpha", identity: "keeper" }),
  });
  assert.equal(created.status, 201);
  const listed = await fetch(`${url}/api/bots`);
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).bots.length, 1);
  const sent = await fetch(`${url}/api/bots/alpha/send`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(sent.status, 200);
  assert.match((await sent.json()).reply, /heard alpha: hi/);
  await server.stop();
});

test("bots endpoint includes the general bot only when the service offers one", async () => {
  const fakeBots = {
    listBots: () => [{ id: "b1", name: "alpha", path: "/tmp/alpha" }],
    listGeneral: () => ({ id: "__general", name: "general", path: "/opt/harness", general: true }),
  };
  const { server, url } = await makeServer(fakeService(), { bots: fakeBots });
  const body = await (await fetch(`${url}/api/bots`)).json();
  assert.equal(body.bots.length, 1);
  assert.equal(body.general.name, "general");
  assert.equal(body.general.path, "/opt/harness");
  await server.stop();

  const bare = await makeServer(fakeService(), { bots: { listBots: () => [] } });
  assert.equal((await (await fetch(`${bare.url}/api/bots`)).json()).general, undefined);
  await bare.server.stop();
});

test("bot sessions endpoints list and switch a bot's conversations", async () => {
  const calls = [];
  const fakeBots = {
    listBots: () => [{ id: "b1", name: "alpha", path: "/tmp/alpha" }],
    async transcript(id) {
      calls.push(["transcript", id]);
      return { status: "idle", messages: [{ role: "user", blocks: [{ kind: "text", text: "hi" }] }], queue: { steering: [], followUp: [] } };
    },
    async listBotSessions(id, limit) {
      calls.push(["sessions", id, limit]);
      if (id === "nope") throw new Error("bot not found: nope");
      return { sessions: [{ file: "/s/a.jsonl", id: "a", name: "Alpha", messages: 3, mtime: 1 }], total: 42 };
    },
    async switchBotSession(id, file) {
      calls.push(["switch", id, file]);
      if (file === "/s/busy.jsonl") throw new Error("bot alpha is busy — wait for its reply");
      return { status: "idle", messages: [{ role: "user", blocks: [{ kind: "text", text: "switched" }] }], queue: { steering: [], followUp: [] } };
    },
    async send() {
      return "ok";
    },
  };
  const { server, url } = await makeServer(fakeService(), { bots: fakeBots });

  const transcript = await (await fetch(`${url}/api/bots/b1`)).json();
  assert.equal(transcript.messages[0].blocks[0].text, "hi");

  const sessions = await (await fetch(`${url}/api/bots/b1/sessions`)).json();
  assert.equal(sessions.sessions[0].file, "/s/a.jsonl");
  assert.equal(sessions.total, 42);
  assert.deepEqual(calls.find((c) => c[0] === "sessions"), ["sessions", "b1", 25]);
  assert.equal((await fetch(`${url}/api/bots/b1/sessions?limit=xyz`)).status, 400);
  assert.equal((await fetch(`${url}/api/bots/nope/sessions`)).status, 404);

  const switched = await fetch(`${url}/api/bots/b1/sessions/switch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file: "/s/a.jsonl" }),
  });
  assert.equal(switched.status, 200);
  assert.equal((await switched.json()).messages[0].blocks[0].text, "switched");

  const missing = await fetch(`${url}/api/bots/b1/sessions/switch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(missing.status, 400);
  await missing.text();

  const busy = await fetch(`${url}/api/bots/b1/sessions/switch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file: "/s/busy.jsonl" }),
  });
  assert.equal(busy.status, 409);
  await busy.text();

  assert.equal((await fetch(`${url}/api/bots/b1/sessions`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${url}/api/bots/b1/sessions/switch`)).status, 405);
  assert.deepEqual(calls[0], ["transcript", "b1"]);
  await server.stop();
});

test("bot options/model/thinking endpoints mirror the main pickers, per bot", async () => {
  const fakeBots = {
    async optionsForBot(id) {
      if (id === "nope") throw new Error("bot not found: nope");
      if (id === "__general") throw new Error("the general bot is the main chat itself (director of directors) — talk to it there, not via bot_send");
      return { models: [{ provider: "router", id: "auto" }], levels: ["off", "high"], selection: { model: null, thinkingLevel: null } };
    },
    async setBotModel(id, provider, modelId) {
      return { model: { provider, id: modelId }, thinkingLevel: null };
    },
    async setBotThinking(id, level) {
      return { model: null, thinkingLevel: level };
    },
  };
  const { server, url } = await makeServer(fakeService(), { bots: fakeBots });

  const opts = await (await fetch(`${url}/api/bots/b1/options`)).json();
  assert.equal(opts.models.length, 1);
  assert.deepEqual(opts.selection, { model: null, thinkingLevel: null });
  assert.equal((await fetch(`${url}/api/bots/nope/options`)).status, 404);
  assert.equal((await fetch(`${url}/api/bots/__general/options`)).status, 400);

  const model = await fetch(`${url}/api/bots/b1/model`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "openrouter", modelId: "x/free" }) });
  assert.equal(model.status, 200);
  assert.deepEqual((await model.json()).selection.model, { provider: "openrouter", id: "x/free" });
  assert.equal((await fetch(`${url}/api/bots/b1/model`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "openrouter" }) })).status, 400);

  const thinking = await fetch(`${url}/api/bots/b1/thinking`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: "high" }) });
  assert.equal(thinking.status, 200);
  assert.equal((await fetch(`${url}/api/bots/b1/thinking`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) })).status, 400);
  await server.stop();
});

test("POST /api/compact compacts the main conversation on demand (the new button's action)", async () => {
  const svc = fakeService();
  const { server, url } = await makeServer(svc);
  const done = await fetch(`${url}/api/compact`, { method: "POST" });
  assert.equal(done.status, 200);
  const body = await done.json();
  assert.equal(body.ok, true);
  assert.equal(body.tokensBefore, 100);
  assert.equal(svc.compactions, 1);
  assert.equal(svc.news, 0); // compacting never starts a fresh session

  svc.compactBusy = true;
  assert.equal((await fetch(`${url}/api/compact`, { method: "POST" })).status, 409);
  assert.equal((await fetch(`${url}/api/compact`)).status, 405);
  await server.stop();
});

test("POST /api/bots/:id/sessions/compact compacts the bot conversation in place", async () => {
  const calls = [];
  const fakeBots = {
    async compactBotSession(id) {
      calls.push(id);
      if (id === "busy1") throw new Error("bot alpha is busy — wait for its reply");
      return { compacted: true, snapshot: { status: "idle", messages: [{ role: "user", blocks: [{ kind: "text", text: "still here" }] }] } };
    },
  };
  const { server, url } = await makeServer(fakeService(), { bots: fakeBots });
  const done = await fetch(`${url}/api/bots/b1/sessions/compact`, { method: "POST" });
  assert.equal(done.status, 200);
  const body = await done.json();
  assert.equal(body.ok, true);
  assert.equal(body.compacted, true);
  assert.equal(body.messages[0].blocks[0].text, "still here"); // history survives compaction
  assert.deepEqual(calls, ["b1"]);

  assert.equal((await fetch(`${url}/api/bots/busy1/sessions/compact`, { method: "POST" })).status, 409);
  assert.equal((await fetch(`${url}/api/bots/b1/sessions/compact`)).status, 405);
  assert.equal((await fetch(`${url}/api/bots/b1/sessions/new`, { method: "POST" })).status, 404); // fresh-start endpoint is gone
  await server.stop();

  const bare = await makeServer(fakeService());
  assert.equal((await fetch(`${bare.url}/api/bots/b1/sessions/compact`, { method: "POST" })).status, 404);
  await bare.server.stop();
});

test("a section bot's cards are confined to its section of the repo", async () => {
  const sectionBot = { id: "b2", name: "abcezam/lms", path: "/repo/src/lms", root: "/repo" };
  const fakeBots = {
    listBots: () => [sectionBot],
    headSha: async () => "bothead123",
  };
  const created = [];
  const fakeBoard = {
    listCards: () => [],
    async createCard(input) {
      created.push(input);
      return { id: "t1", ...input };
    },
  };
  const { server, url } = await makeServer(fakeService(), { board: fakeBoard, bots: fakeBots, getBaseSha: async () => "mainhead999" });
  const json = { "content-type": "application/json" };

  const inside = await fetch(`${url}/api/board/cards`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ title: "T", goal: "G", scope: ["src/lms/a.ts"], botId: "b2" }),
  });
  assert.equal(inside.status, 201);
  await inside.text();

  const outside = await fetch(`${url}/api/board/cards`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ title: "T", goal: "G", scope: ["src/seo/b.ts"], botId: "b2" }),
  });
  assert.equal(outside.status, 400);
  assert.match((await outside.json()).error, /outside this bot's section/);
  assert.equal(created.length, 1); // the confined-out card was never created
  await server.stop();
});

test("new-session clears the board unless a card is running", async () => {
  const service = fakeService();
  let news = 0;
  service.newSession = async () => {
    news += 1;
    return { cancelled: false };
  };
  const cards = [{ id: "t1", status: "queued" }];
  let resets = 0;
  const fakeBoard = { listCards: () => structuredClone(cards) };
  const { server, url } = await makeServer(service, {
    board: fakeBoard,
    onSessionReset: async () => {
      resets += 1;
      cards.length = 0;
    },
  });
  const ok = await fetch(`${url}/api/new-session`, { method: "POST" });
  assert.equal(ok.status, 200);
  assert.equal(resets, 1);
  assert.equal(cards.length, 0);

  cards.push({ id: "t2", status: "running" });
  const blocked = await fetch(`${url}/api/new-session`, { method: "POST" });
  assert.equal(blocked.status, 409);
  assert.equal(news, 1); // not called again
  assert.equal(resets, 1);
  await server.stop();
});

test("sessions endpoint pages by limit and validates it", async () => {
  const service = fakeService();
  const seenLimits = [];
  service.listSessions = async (limit) => {
    seenLimits.push(limit);
    return { sessions: [{ file: "/tmp/s/a.jsonl", id: "a", name: "Alpha", messages: 2, mtime: 1 }], total: 600 };
  };
  const { server, url } = await makeServer(service);
  const dflt = await (await fetch(`${url}/api/sessions`)).json();
  assert.equal(seenLimits.at(-1), 25);
  assert.equal(dflt.total, 600);
  assert.equal(dflt.sessions[0].name, "Alpha");
  await fetch(`${url}/api/sessions?limit=2`);
  assert.equal(seenLimits.at(-1), 2);
  assert.equal((await fetch(`${url}/api/sessions?limit=-1`)).status, 400);
  assert.equal((await fetch(`${url}/api/sessions?limit=abc`)).status, 400);
  await server.stop();
});

test("sessions list and switch round-trip, bad switch is 400", async () => {
  const { server, service, url } = await makeServer();
  const list = await fetch(`${url}/api/sessions`);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).sessions[0].name, "Alpha");
  const switched = await fetch(`${url}/api/sessions/switch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file: "/tmp/s/a.jsonl" }),
  });
  assert.equal(switched.status, 200);
  assert.equal(service.switchedTo, "/tmp/s/a.jsonl");
  const bad = await fetch(`${url}/api/sessions/switch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(bad.status, 400);
  await bad.text();
  await server.stop();
});

test("a bot-bound card stamps the bot repo HEAD as its base, not the main repo's", async () => {
  const bot = { id: "b9", name: "beta", path: "/tmp/beta" };
  const fakeBots = {
    listBots: () => [bot],
    headSha: async (id) => (id === "b9" ? "bothead123" : null),
  };
  const fakeBoard = {
    listCards: () => [],
    async createCard(input) {
      return { id: "t1", ...input };
    },
  };
  const { server, url } = await makeServer(fakeService(), { board: fakeBoard, bots: fakeBots, getBaseSha: async () => "mainhead999" });
  const res = await fetch(`${url}/api/board/cards`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "T", goal: "G", scope: ["a.txt"], botId: "b9" }),
  });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).card.baseSha, "bothead123");
  await server.stop();
});

test("switching sessions also resets the board, and refuses while a card runs", async () => {
  const service = fakeService();
  let switches = 0;
  service.switchSession = async () => {
    switches += 1;
    return { cancelled: false };
  };
  const cards = [{ id: "t1", status: "queued" }];
  let resets = 0;
  const { server, url } = await makeServer(service, {
    board: { listCards: () => structuredClone(cards) },
    onSessionReset: async () => {
      resets += 1;
      cards.length = 0;
    },
  });
  const json = { "content-type": "application/json" };
  const ok = await fetch(`${url}/api/sessions/switch`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ file: "/tmp/s/a.jsonl" }),
  });
  assert.equal(ok.status, 200);
  assert.equal(resets, 1);
  cards.push({ id: "t2", status: "running" });
  const blocked = await fetch(`${url}/api/sessions/switch`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ file: "/tmp/s/a.jsonl" }),
  });
  assert.equal(blocked.status, 409);
  assert.equal(switches, 1);
  await server.stop();
});

test("a bot-bound card whose bot repo has no HEAD gets no baseSha fallback", async () => {
  const fakeBots = {
    listBots: () => [{ id: "b9", name: "beta", path: "/tmp/beta" }],
    headSha: async () => null,
  };
  const fakeBoard = {
    listCards: () => [],
    async createCard(input) {
      return { id: "t1", ...input };
    },
  };
  const { server, url } = await makeServer(fakeService(), {
    board: fakeBoard,
    bots: fakeBots,
    getBaseSha: async () => "mainhead999",
  });
  const res = await fetch(`${url}/api/board/cards`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "T", goal: "G", scope: ["a.txt"], botId: "b9" }),
  });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).card.baseSha, null);
  await server.stop();
});

test("publish with a malformed body is 400 and never publishes", async () => {
  let published = 0;
  const { server, url } = await makeServer(fakeService(), {
    board: { listCards: () => [{ id: "t1", status: "merged", branch: "task/t1" }] },
    onPublishCard: async () => {
      published += 1;
      return { ok: true };
    },
  });
  const res = await fetch(`${url}/api/board/cards/t1/publish`, { method: "POST", body: "{not json" });
  assert.equal(res.status, 400);
  assert.equal(published, 0);
  await server.stop();
});

test("a bad body is 400 and an empty message is 400", async () => {
  const { server, url } = await makeServer();
  const bad = await fetch(`${url}/api/prompt`, { method: "POST", body: "{" });
  assert.equal(bad.status, 400);
  const empty = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "   " }),
  });
  assert.equal(empty.status, 400);
  await server.stop();
});

test("an oversized body is 413", async () => {
  const { server, url } = await makeServer(fakeService(), { bodyLimit: 16 });
  const big = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "x".repeat(100) }),
  });
  assert.equal(big.status, 413);
  await server.stop();
});

test("a rejected prompt is 409 with pi's error", async () => {
  const service = fakeService();
  service.prompt = async () => {
    throw new PromptRejected("agent is busy");
  };
  const { server, url } = await makeServer(service);
  const response = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /busy/);
  await server.stop();
});

test("options are read and model/thinking changes are validated", async () => {
  const { server, url, service } = await makeServer();

  const options = await fetch(`${url}/api/options`);
  assert.equal(options.status, 200);
  assert.deepEqual(await options.json(), {
    models: [{ provider: "fake", id: "one" }],
    levels: ["off", "high"],
    selection: null,
  });

  const json = { "content-type": "application/json" };
  const badModel = await fetch(`${url}/api/model`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ provider: "fake" }),
  });
  assert.equal(badModel.status, 400);
  await badModel.text();

  const model = await fetch(`${url}/api/model`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ provider: "fake", modelId: "two" }),
  });
  assert.equal(model.status, 200);
  assert.equal((await model.json()).ok, true);
  assert.deepEqual(service.model, { provider: "fake", modelId: "two" });

  const badThinking = await fetch(`${url}/api/thinking`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({}),
  });
  assert.equal(badThinking.status, 400);
  await badThinking.text();

  const thinking = await fetch(`${url}/api/thinking`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ level: "high" }),
  });
  assert.equal(thinking.status, 200);
  await thinking.json();
  assert.equal(service.thinking, "high");
  await server.stop();
});

test("unknown paths are 404 and wrong methods 405", async () => {
  const { server, url } = await makeServer();
  assert.equal((await fetch(`${url}/nope`)).status, 404);
  assert.equal((await fetch(`${url}/api/prompt`)).status, 405);
  await server.stop();
});

test("static files are served with types and no traversal", async () => {
  const { server, url } = await makeServer();
  const index = await fetch(`${url}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /text\/html/);
  assert.match(await index.text(), /id="app"/);
  const js = await fetch(`${url}/app.js`);
  assert.match(js.headers.get("content-type"), /javascript/);
  const escape = await fetch(`${url}/..%2f..%2fetc%2fpasswd`);
  assert.notEqual(escape.status, 200);
  await server.stop();
});

test("sse sends a snapshot, streams domain events and unsubscribes on close", async () => {
  const { server, service, url } = await makeServer();
  const controller = new AbortController();
  const response = await fetch(`${url}/api/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (needle) => {
    while (!text.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    assert.ok(text.includes(needle), `missing ${needle} in ${text}`);
  };
  await readUntil("event: snapshot");
  assert.equal(service.subscribers(), 1);
  service.emit({ type: "text_delta", index: 0, text: "hi" });
  await readUntil("event: domain");
  assert.match(text, /"text":"hi"/);
  await readUntil("event: state");
  controller.abort();
  const deadline = Date.now() + 1000;
  while (service.subscribers() > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(service.subscribers(), 0);
  await server.stop();
});
