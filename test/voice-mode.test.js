import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VoiceModeStore } from "../src/app/voice-mode.js";

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "voice-mode-")), "voice-mode.json");

test("defaults to off/fa when the file is missing or corrupt", () => {
  const missing = new VoiceModeStore({ file: tempFile() }).load();
  assert.deepEqual(missing, { on: false, lang: "fa" });
  const file = tempFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{corrupt");
  assert.deepEqual(new VoiceModeStore({ file }).load(), { on: false, lang: "fa" });
});

test("set persists and a fresh instance loads it back", () => {
  const file = tempFile();
  const store = new VoiceModeStore({ file });
  assert.deepEqual(store.set({ on: true, lang: "en" }), { on: true, lang: "en" });
  assert.deepEqual(new VoiceModeStore({ file }).load(), { on: true, lang: "en" });
  assert.deepEqual(store.set({ on: false }), { on: false, lang: "en" }); // lang omitted → keep previous
});

test("invalid on/lang are rejected", () => {
  const store = new VoiceModeStore({ file: tempFile() });
  assert.throws(() => store.set({ on: "yes" }), /boolean/);
  assert.throws(() => store.set({ on: true, lang: "de" }), /lang/);
  assert.throws(() => store.set(null), /boolean/);
});
