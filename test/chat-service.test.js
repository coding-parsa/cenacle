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
    async start() {
      this.started = true;
      return { sessionFile: "/tmp/s.jsonl" };
    },
    async prompt(text) {
      calls.push(["prompt", text]);
      return { disposition: "started" };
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

const make = () => {
  const engine = fakeEngine();
  const service = new ChatService({ engine, session: new ChatSession({ now: () => 5 }) });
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

test("a rejected prompt keeps the user message and marks the error", async () => {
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
  assert.equal(snap.messages[0].role, "user");
  assert.equal(snap.status, "error");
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

test("stop detaches from the engine and stops it", async () => {
  const { engine, service } = make();
  await service.start();
  assert.equal(engine.started, true);
  await service.stop();
  assert.equal(engine.stopped, true);
  assert.equal(engine.listenerCount(), 0);
});
