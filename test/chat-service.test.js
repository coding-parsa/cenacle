import test from "node:test";
import assert from "node:assert/strict";
import { ChatSession } from "../src/core/chat.js";
import { ChatService, PromptRejected } from "../src/app/chat-service.js";

function fakeEngine() {
  const listeners = new Set();
  const calls = [];
  return {
    calls,
    started: false,
    stopped: false,
    contextTokens: 500,
    compactions: 0,
    async sessionStats() {
      return {
        contextUsage: { tokens: this.contextTokens, contextWindow: 1000, percent: this.contextTokens ? 50 : null },
        cost: 0.42,
        totalMessages: 7,
      };
    },
    async compact() {
      this.compactions += 1;
      const before = this.contextTokens;
      this.contextTokens = 0;
      return { summary: "s", firstKeptEntryId: "x", tokensBefore: before, estimatedTokensAfter: 10 };
    },
    selection: { model: { provider: "fake", id: "one" }, thinkingLevel: "low" },
    selectionSnapshot() {
      return structuredClone(this.selection);
    },
    async availableModels() {
      return [
        { provider: "fake", id: "one" },
        { provider: "fake", id: "two" },
      ];
    },
    async availableThinkingLevels() {
      return ["off", "low"];
    },
    async setModel(provider, modelId) {
      this.selection.model = { provider, id: modelId };
      return this.selectionSnapshot();
    },
    async setThinkingLevel(level) {
      this.selection.thinkingLevel = level;
      return this.selectionSnapshot();
    },
    async start() {
      this.started = true;
      return { sessionFile: "/tmp/s.jsonl" };
    },
    async prompt(text) {
      calls.push(["prompt", text]);
      if (this.deliverPrompt !== false) this.emit({ type: "user_message", text });
      return { disposition: this.deliverPrompt === false ? "queued" : "started" };
    },
    async newSession() {
      calls.push(["newSession"]);
      return { cancelled: false };
    },
    async switchSession(file) {
      calls.push(["switchSession", file]);
      return { cancelled: false };
    },
    listSessions() {
      return [{ file: "/tmp/s.jsonl", id: "s1", name: "Alpha", messages: 3 }];
    },
    async steer(text) {
      calls.push(["steer", text]);
      this.emit({ type: "user_message", text });
      return { disposition: "queued" };
    },
    async clearQueue() {
      calls.push(["clearQueue"]);
      return { steering: ["s"], followUp: ["f"] };
    },
    async abort() {
      calls.push(["abort"]);
    },
    async history() {
      return [];
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) {
      for (const listener of listeners) listener(event);
    },
    listenerCount: () => listeners.size,
    async stop() {
      this.stopped = true;
    },
  };
}

const make = (opts = {}) => {
  const engine = fakeEngine();
  const service = new ChatService({ engine, session: new ChatSession({ now: () => 5 }), ...opts });
  return { engine, service };
};

test("prompt echoes the user message and forwards to the engine", async () => {
  const { engine, service } = make();
  const result = await service.prompt("hello");
  assert.deepEqual(result, { disposition: "started" });
  assert.deepEqual(engine.calls, [["prompt", "hello"]]);
  const snap = service.snapshot();
  assert.equal(snap.messages[0].role, "user");
  assert.equal(snap.messages[0].blocks[0].text, "hello");
});

test("engine events reach the session and every subscriber", async () => {
  const { engine, service } = make();
  const seen = [];
  service.subscribe((event) => seen.push(event.type));
  engine.emit({ type: "turn_started" });
  engine.emit({ type: "text_delta", index: 0, text: "hi" });
  assert.deepEqual(seen, ["turn_started", "text_delta"]);
  assert.equal(service.snapshot().messages.at(-1).blocks[0].text, "hi");
});

test("a rejected prompt never enters the transcript; the error is noticed", async () => {
  const { engine, service } = make();
  engine.prompt = async () => {
    throw new Error("pi refused: busy");
  };
  await assert.rejects(() => service.prompt("hello"), (err) => {
    assert.ok(err instanceof PromptRejected);
    assert.match(err.message, /busy/);
    return true;
  });
  const snap = service.snapshot();
  assert.equal(snap.messages.some((m) => m.role === "user"), false);
  assert.equal(snap.status, "error");
  assert.match(snap.messages.at(-1).blocks[0].text, /busy/);
});

test("a queued follow-up stays out of the transcript until pi delivers it", async () => {
  const { engine, service } = make();
  engine.deliverPrompt = false;
  await service.prompt("later please");
  assert.equal(service.snapshot().messages.length, 0);
  service.receive({ type: "queue_update", steering: [], followUp: ["later please"] });
  assert.deepEqual(service.snapshot().queue.followUp, ["later please"]);
  assert.equal(service.snapshot().messages.length, 0);
  engine.emit({ type: "user_message", text: "later please" });
  assert.equal(service.snapshot().messages.length, 1);
  assert.equal(service.snapshot().messages[0].blocks[0].text, "later please");
});

test("steer echoes a marked user message and forwards to the engine", async () => {
  const { engine, service } = make();
  const result = await service.steer("change direction");
  assert.deepEqual(result, { disposition: "queued" });
  assert.deepEqual(engine.calls, [["steer", "change direction"]]);
  const snap = service.snapshot();
  assert.equal(snap.messages[0].blocks[0].kind, "steer");
});

test("clearQueue empties the snapshot queue and returns what was removed", async () => {
  const { engine, service } = make();
  service.receive({ type: "queue_update", steering: ["s"], followUp: ["f"] });
  const cleared = await service.clearQueue();
  assert.deepEqual(cleared, { steering: ["s"], followUp: ["f"] });
  assert.deepEqual(service.snapshot().queue, { steering: [], followUp: [] });
  assert.ok(engine.calls.some((c) => c[0] === "clearQueue"));
});

test("newSession clears the transcript only when pi accepts", async () => {
  const { service } = make();
  service.receive({ type: "user_message", text: "old" });
  const result = await service.newSession();
  assert.deepEqual(result, { cancelled: false });
  assert.deepEqual(service.snapshot().messages, []);

  const cancelled = make();
  cancelled.engine.newSession = async () => ({ cancelled: true });
  cancelled.service.receive({ type: "user_message", text: "keep me" });
  assert.deepEqual(await cancelled.service.newSession(), { cancelled: true });
  assert.equal(cancelled.service.snapshot().messages.length, 1);
});

test("compaction runs at settle when context passes the threshold, once", async () => {
  const { engine, service } = make();
  service.setCompactionThreshold(100);
  service.receive({ type: "settled" });
  await service.compactionPromise;
  assert.equal(engine.compactions, 1);
  service.receive({ type: "settled" });
  await service.compactionPromise;
  assert.equal(engine.compactions, 1); // context now under the threshold
});

test("no compaction under the threshold or when it is off", async () => {
  const { engine, service } = make();
  service.receive({ type: "settled" });
  await service.compactionPromise;
  assert.equal(engine.compactions, 0);
  service.setCompactionThreshold(10_000);
  service.receive({ type: "settled" });
  await service.compactionPromise;
  assert.equal(engine.compactions, 0);
});

test("compactNow compacts on demand, then the display looks like a fresh chat", async () => {
  const { engine, service } = make(); // threshold off by default in make()
  service.receive({ type: "user_message", text: "keep me" });
  const result = await service.compactNow();
  assert.equal(engine.compactions, 1);
  assert.equal(result.tokensBefore, 500);
  const snap = service.snapshot();
  // appearance: like a new chat — pre-compact messages are gone from view...
  assert.ok(!snap.messages.some((m) => m.blocks.some((b) => b.text === "keep me")));
  // ...but only the notice remains, and the conversation itself continued
  // (same pi session — the engine was never asked for a new session).
  const notices = snap.messages.flatMap((m) => m.blocks).filter((b) => b.kind === "notice").map((b) => b.text);
  assert.ok(notices.some((t) => /compacted: 500/.test(t)), notices.join("|"));
  assert.equal(snap.status, "idle");
});

test("compactNow refuses while working and surfaces a pi refusal without losing history", async () => {
  const { engine, service } = make();
  service.receive({ type: "user_message", text: "still here" });
  service.receive({ type: "turn_started" });
  await assert.rejects(() => service.compactNow(), /busy/);
  service.receive({ type: "settled" });
  await service.compactionPromise;
  engine.compact = async () => {
    throw new Error("Nothing to compact (session too small)");
  };
  await assert.rejects(() => service.compactNow(), /Nothing to compact/);
  const snap = service.snapshot();
  assert.ok(snap.messages.some((m) => m.blocks.some((b) => b.text === "still here")));
  const notices = snap.messages.flatMap((m) => m.blocks).filter((b) => b.kind === "notice").map((b) => b.text);
  assert.ok(notices.some((t) => /Nothing to compact/.test(t)), notices.join("|"));
});

test("the threshold rides in the snapshot and options", async () => {
  const { service } = make();
  service.setCompactionThreshold(1234);
  assert.equal(service.snapshot().compactionThresholdTokens, 1234);
  assert.equal((await service.options()).compactionThresholdTokens, 1234);
  service.setCompactionThreshold(null);
  assert.equal(service.snapshot().compactionThresholdTokens, null);
});

test("settled refreshes session stats into the snapshot", async () => {
  const { engine, service } = make();
  assert.equal(service.snapshot().stats, null);
  service.receive({ type: "settled" });
  await service.statsPromise;
  const stats = service.snapshot().stats;
  assert.equal(stats.contextTokens, engine.contextTokens);
  assert.equal(stats.contextWindow, 1000);
  assert.equal(stats.cost, 0.42);
});

test("after an engine crash the lost queue is re-sent once and a notice lands", async () => {
  const { engine, service } = make();
  engine.deliverPrompt = false; // requeued follow-ups stay queued in this fake
  service.receive({ type: "queue_update", steering: [], followUp: ["later please"] });
  engine.emit({ type: "engine_status", status: "error" });
  engine.emit({ type: "engine_status", status: "idle" });
  await service.recoveryPromise;
  const prompts = engine.calls.filter((c) => c[0] === "prompt").map((c) => c[1]);
  assert.deepEqual(prompts, ["later please"]);
  const notices = service.snapshot().messages.flatMap((m) => m.blocks).filter((b) => b.kind === "notice");
  assert.ok(notices.some((b) => /recovered/.test(b.text)));
});

test("queue changes are reported to the persistence callback", async () => {
  const seen = [];
  const engine = fakeEngine();
  const service = new ChatService({
    engine,
    session: new ChatSession({ now: () => 5 }),
    onQueueChange: (queue) => seen.push(structuredClone(queue)),
  });
  service.receive({ type: "queue_update", steering: ["s"], followUp: ["f"] });
  assert.deepEqual(seen.at(-1), { steering: ["s"], followUp: ["f"] });
  await service.clearQueue();
  assert.deepEqual(seen.at(-1), { steering: [], followUp: [] });
  service.receive({ type: "queue_update", steering: [], followUp: ["f"] });
  service.receive({ type: "user_message", text: "f" });
  assert.deepEqual(seen.at(-1), { steering: [], followUp: [] });
});

test("restoreQueue re-sends a persisted queue after a server restart", async () => {
  const { engine, service } = make();
  await service.restoreQueue({ steering: ["s1"], followUp: ["f1", "f2"] });
  assert.deepEqual(engine.calls, [
    ["steer", "s1"],
    ["prompt", "f1"],
    ["prompt", "f2"],
  ]);
  // the fake delivers instantly, so the queue snapshot drains as each lands
  assert.deepEqual(service.snapshot().queue, { steering: [], followUp: [] });
});

test("a provider error on a delivered prompt re-sends it, with a cap", async () => {
  const { engine, service } = make();
  await service.prompt("do the thing");
  const prompts = () => engine.calls.filter((c) => c[0] === "prompt").length;
  assert.equal(prompts(), 1);
  for (let i = 0; i < 5; i++) {
    engine.emit({ type: "notice", level: "error", text: "429: provider down" });
    await service.retryPromise;
  }
  assert.equal(prompts(), 3); // original + 2 retries, then it stops
});

test("a successful turn clears the retry budget", async () => {
  const { engine, service } = make();
  await service.prompt("do the thing");
  engine.emit({ type: "notice", level: "error", text: "boom" });
  await service.retryPromise;
  engine.emit({ type: "text_end", index: 0, text: "done" });
  engine.emit({ type: "settled", aborted: false });
  engine.emit({ type: "user_message", text: "do the thing" });
  engine.emit({ type: "notice", level: "error", text: "boom again" });
  await service.retryPromise;
  const prompts = engine.calls.filter((c) => c[0] === "prompt").length;
  assert.equal(prompts, 3);
});

test("narration text_end does not disarm the retry for a later provider error", async () => {
  const { engine, service } = make();
  await service.prompt("do the thing");
  engine.emit({ type: "text_end", index: 0, text: "checking..." });
  engine.emit({ type: "notice", level: "error", text: "400 invalid request" });
  await service.retryPromise;
  const prompts = engine.calls.filter((c) => c[0] === "prompt").length;
  assert.equal(prompts, 2);
});

test("a retry re-send is delivered marked retry, not as a fresh user message", async () => {
  const { engine, service } = make();
  await service.prompt("do the thing"); // the fake engine delivers it as a user_message
  engine.emit({ type: "notice", level: "error", text: "boom" });
  await service.retryPromise; // retry re-prompt goes out with retrying armed; the fake delivers it too
  const userBlocks = service.snapshot().messages
    .filter((m) => m.role === "user")
    .flatMap((m) => m.blocks);
  assert.deepEqual(userBlocks.map((b) => b.kind), ["text", "retry"]);
});

test("an engine crash notice does not trigger a prompt retry", async () => {
  const { engine, service } = make();
  await service.prompt("do the thing");
  engine.emit({ type: "engine_error", message: "pi exited" });
  await service.retryPromise;
  const prompts = engine.calls.filter((c) => c[0] === "prompt").length;
  assert.equal(prompts, 1);
});

test("two settled events in flight compact only once", async () => {
  const { engine, service } = make();
  service.setCompactionThreshold(100);
  const realStats = engine.sessionStats.bind(engine);
  engine.sessionStats = async () => {
    await new Promise((r) => setTimeout(r, 30));
    return realStats();
  };
  service.receive({ type: "settled" });
  service.receive({ type: "settled" });
  await service.compactionPromise;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(engine.compactions, 1);
});

test("abort during the retry delay cancels the retry", async () => {
  const engine = fakeEngine();
  const service = new ChatService({ engine, session: new ChatSession({ now: () => 5 }), retryDelayMs: 60 });
  await service.prompt("do it");
  engine.emit({ type: "notice", level: "error", text: "provider down" });
  await service.abort();
  await service.retryPromise;
  const prompts = engine.calls.filter((c) => c[0] === "prompt").length;
  assert.equal(prompts, 1);
});

test("listSessions pages through the engine with a default limit of 25", async () => {
  const { engine, service } = make();
  let seenLimit = null;
  engine.listSessionsPage = async (limit) => {
    seenLimit = limit;
    return { sessions: [{ file: "/tmp/s.jsonl", id: "s1", name: "Alpha", messages: 3 }], total: 99 };
  };
  const paged = await service.listSessions(7);
  assert.equal(seenLimit, 7);
  assert.equal(paged.total, 99);
  await service.listSessions();
  assert.equal(seenLimit, 25);
});

test("listSessions wraps engines without paging support", async () => {
  const { service } = make();
  const result = await service.listSessions(25);
  assert.equal(result.total, 1); // the fake engine's single canned session
  assert.equal(result.sessions.length, 1);
});

test("switchSession resets the transcript and replays the target history", async () => {
  const { engine, service } = make();
  service.receive({ type: "user_message", text: "old session" });
  engine.history = async () => [{ type: "user_message", text: "from alpha session" }];
  const result = await service.switchSession("/tmp/sessions/alpha.jsonl");
  assert.deepEqual(result, { cancelled: false });
  const texts = service.snapshot().messages.flatMap((m) => m.blocks.map((b) => b.text));
  assert.deepEqual(texts, ["from alpha session"]);
  assert.deepEqual((await service.listSessions()).sessions, [{ file: "/tmp/s.jsonl", id: "s1", name: "Alpha", messages: 3 }]);
});

test("newSession and switchSession refuse while a turn is running", async () => {
  const { service } = make();
  service.receive({ type: "turn_started" });
  await assert.rejects(() => service.newSession(), /busy/);
  await assert.rejects(() => service.switchSession("/tmp/s.jsonl"), /busy/);
});

test("abort is forwarded to the engine", async () => {
  const { engine, service } = make();
  await service.abort();
  assert.deepEqual(engine.calls, [["abort"]]);
});

test("unsubscribe stops delivery but the session keeps applying", async () => {
  const { engine, service } = make();
  const seen = [];
  const off = service.subscribe((event) => seen.push(event.type));
  off();
  engine.emit({ type: "settled" });
  assert.deepEqual(seen, []);
  assert.equal(service.snapshot().status, "idle");
});

test("options bundle models, levels and the current selection", async () => {
  const { service } = make();
  const options = await service.options();
  assert.equal(options.models.length, 2);
  assert.deepEqual(options.levels, ["off", "low"]);
  assert.equal(options.selection.thinkingLevel, "low");
});

test("model and thinking changes go through the engine and land in the snapshot", async () => {
  const { service } = make();
  await service.setModel("fake", "two");
  await service.setThinking("high");
  const snap = service.snapshot();
  assert.equal(snap.selection.model.id, "two");
  assert.equal(snap.selection.thinkingLevel, "high");
});

test("stop detaches from the engine and stops it", async () => {
  const { engine, service } = make();
  await service.start();
  assert.equal(engine.started, true);
  await service.stop();
  assert.equal(engine.stopped, true);
  assert.equal(engine.listenerCount(), 0);
});
