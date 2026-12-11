import test from "node:test";
import assert from "node:assert/strict";
import { chainForTier, DEFAULT_CHAIN, DEFAULT_TIER_MODELS, tierModelsFromEnv } from "../src/app/tier-models.js";

test("defaults: each tier heads its own chain, seeded from the default chain", () => {
  assert.equal(DEFAULT_TIER_MODELS.fast, "opencode-go/muse-ember-1.1-free");
  const chain = chainForTier("strong", {});
  const parts = chain.split(",");
  assert.equal(parts[0], DEFAULT_TIER_MODELS.strong);
  assert.deepEqual(parts.slice(1), DEFAULT_CHAIN.filter((m) => m !== DEFAULT_TIER_MODELS.strong));
});

test("the tier head is not duplicated when it is already in the default chain", () => {
  const chain = chainForTier("fast", {}).split(",");
  assert.equal(chain.filter((m) => m === DEFAULT_TIER_MODELS.fast).length, 1);
  assert.equal(chain[0], DEFAULT_TIER_MODELS.fast);
});

test("env overrides a tier model and the whole default chain", () => {
  const env = {
    PIDESK_TIER_STRONG: "anthropic/claude-sonnet-4-5",
    PI_ROUTER_CHAIN: "x/a,x/b",
  };
  const models = tierModelsFromEnv(env);
  assert.equal(models.strong, "anthropic/claude-sonnet-4-5");
  assert.equal(models.fast, DEFAULT_TIER_MODELS.fast);
  assert.equal(chainForTier("strong", env), "anthropic/claude-sonnet-4-5,x/a,x/b");
  assert.equal(chainForTier("fast", env), "opencode-go/muse-ember-1.1-free,x/a,x/b");
});

test("unknown or missing tier falls back to the default chain", () => {
  assert.equal(chainForTier("mega", {}), DEFAULT_CHAIN.join(","));
  assert.equal(chainForTier(undefined, {}), DEFAULT_CHAIN.join(","));
  assert.equal(chainForTier("standard", {}).split(",")[0], "opencode-go/subq-savant-1.4-free");
});

test("blank env values are ignored", () => {
  const models = tierModelsFromEnv({ PIDESK_TIER_FAST: "  ", PI_ROUTER_CHAIN: "" });
  assert.equal(models.fast, DEFAULT_TIER_MODELS.fast);
});
