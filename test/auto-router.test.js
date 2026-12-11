import test from "node:test";
import assert from "node:assert/strict";
import autoRouter from "../src/extensions/auto-router.js";

function setup(chain) {
  process.env.PI_ROUTER_CHAIN = chain;
  let def = null;
  autoRouter({
    registerVirtualModel(definition) {
      def = definition;
    },
  });
  const ctx = {
    modelRegistry: {
      find: (provider, id) => ({ provider, id }),
    },
  };
  return { def, ctx };
}

const route = (def, ctx, request) => def.route(request, ctx);

test("the router registers router/auto with a failover chain", async () => {
  const { def, ctx } = setup("prov/a,prov/b,prov/c");
  assert.equal(def.provider, "router");
  assert.equal(def.id, "auto");
  const first = await route(def, ctx, { reason: "user", thinkingLevel: "high", state: undefined });
  assert.equal(first.model.id, "a");
  assert.equal(first.thinkingLevel, "high");
  assert.deepEqual(first.state, { index: 0 });
});

test("a retry advances to the next model in the chain and remembers it", async () => {
  const { def, ctx } = setup("prov/a,prov/b,prov/c");
  const failed = { model: { provider: "prov", id: "a" }, message: { stopReason: "error", errorMessage: "429" } };
  const second = await route(def, ctx, { reason: "retry", failed, state: { index: 0 } });
  assert.equal(second.model.id, "b");
  assert.deepEqual(second.state, { index: 1 });
  const failedB = { model: { provider: "prov", id: "b" }, message: { stopReason: "error", errorMessage: "down" } };
  const third = await route(def, ctx, { reason: "retry", failed: failedB, state: { index: 1 } });
  assert.equal(third.model.id, "c");
});

test("continuations stay sticky on the model that worked", async () => {
  const { def, ctx } = setup("prov/a,prov/b");
  const previous = { model: { provider: "prov", id: "b" }, thinkingLevel: "low" };
  const out = await route(def, ctx, { reason: "continuation", previous, state: { index: 1 } });
  assert.equal(out.model.id, "b");
  assert.equal(out.state, undefined);
});

test("a fresh user request after a failed turn advances past the failed model", async () => {
  const { def, ctx } = setup("prov/a,prov/b,prov/c");
  const messages = [
    { role: "user", content: "do it" },
    { role: "assistant", provider: "prov", model: "a", stopReason: "error", content: [] },
    { role: "user", content: "do it" },
  ];
  const out = await route(def, ctx, { reason: "user", thinkingLevel: "low", state: { index: 0 }, messages });
  assert.equal(out.model.id, "b");
  assert.deepEqual(out.state, { index: 1 });
});

test("when the chain is exhausted the last model is returned (pi then gives up)", async () => {
  const { def, ctx } = setup("prov/a,prov/b");
  const failed = { model: { provider: "prov", id: "b" }, message: { stopReason: "error", errorMessage: "down" } };
  const out = await route(def, ctx, { reason: "retry", failed, state: { index: 1 } });
  assert.equal(out.model.id, "b");
});

test("a direct request (compaction summary) uses the chain head", async () => {
  const { def, ctx } = setup("prov/a,prov/b");
  const out = await route(def, ctx, { reason: "direct", state: undefined });
  assert.equal(out.model.id, "a");
});
