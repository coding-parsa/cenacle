import test from "node:test";
import assert from "node:assert/strict";
import { DirectorService } from "../src/app/director-service.js";

function fakeEngine() {
  const listeners = new Set();
  return {
    prompts: [],
    started: false,
    stopped: false,
    async start() {
      this.started = true;
      return {};
    },
    async prompt(text) {
      this.prompts.push(text);
      this.emit({ type: "user_message", text });
      this.emit({ type: "text_end", index: 0, text: "planned" });
      this.emit({ type: "settled", aborted: false });
      return { disposition: "started" };
    },
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(event) {
      for (const fn of listeners) fn(event);
    },
    async history() {
      return [];
    },
    async stop() {
      this.stopped = true;
    },
  };
}

test("director prompt forwards to its engine and accumulates a transcript", async () => {
  const engine = fakeEngine();
  const service = new DirectorService({ engine });
  await service.start();
  await service.prompt("build the thing");
  assert.deepEqual(engine.prompts, ["build the thing"]);
  const snap = service.snapshot();
  assert.equal(snap.status, "idle");
  assert.equal(snap.messages.length, 2);
  await service.stop();
  assert.equal(engine.stopped, true);
});

test("director events fan out to subscribers", async () => {
  const engine = fakeEngine();
  const service = new DirectorService({ engine });
  const seen = [];
  service.subscribe((event) => seen.push(event.type));
  engine.emit({ type: "turn_started" });
  assert.deepEqual(seen, ["turn_started"]);
  assert.equal(service.snapshot().status, "working");
});
