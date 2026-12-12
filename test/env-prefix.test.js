// Cenacle was pidesk-mini until the 2026-12 rename: an existing systemd
// EnvironmentFile still speaks PIDESK_MINI_*. The legacy prefix must fill
// in wherever the new CENACLE_* name is absent — and never win over it.

import assert from "node:assert/strict";
import test from "node:test";
import { applyLegacyEnvPrefix } from "../src/core/env.js";

test("legacy PIDESK_MINI_* fills missing CENACLE_* keys, legacy kept", () => {
  const env = { PIDESK_MINI_PORT: "5191", PIDESK_MINI_DATA: "/tmp/x" };
  applyLegacyEnvPrefix(env);
  assert.equal(env.CENACLE_PORT, "5191");
  assert.equal(env.CENACLE_DATA, "/tmp/x");
  assert.equal(env.PIDESK_MINI_PORT, "5191"); // kept: other readers may still use it
});

test("the new CENACLE_* name wins when both are set", () => {
  const env = { PIDESK_MINI_PORT: "5191", CENACLE_PORT: "5202" };
  applyLegacyEnvPrefix(env);
  assert.equal(env.CENACLE_PORT, "5202");
});

test("an explicitly empty new value still wins over the legacy one", () => {
  const env = { PIDESK_MINI_HOST: "0.0.0.0", CENACLE_HOST: "" };
  applyLegacyEnvPrefix(env);
  assert.equal(env.CENACLE_HOST, "");
});

test("unrelated keys are untouched and no reverse keys are invented", () => {
  const env = { CENACLE_PORT: "5202", HOME: "/home/x", PI_MODEL: "m" };
  applyLegacyEnvPrefix(env);
  assert.deepEqual(env, { CENACLE_PORT: "5202", HOME: "/home/x", PI_MODEL: "m" });
});

test("idempotent: applying twice changes nothing the second time", () => {
  const env = { PIDESK_MINI_PORT: "5191" };
  applyLegacyEnvPrefix(env);
  const once = { ...env };
  applyLegacyEnvPrefix(env);
  assert.deepEqual(env, once);
});
