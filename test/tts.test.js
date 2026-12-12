import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createEdgeTtsSpeak, createEspeakSpeak, edgeCliVoiceFor, espeakVoiceFor } from "../src/app/tts.js";

test("espeak voice mapping: fa stays fa, en stays en, anything else defaults to fa (UI default)", () => {
  assert.equal(espeakVoiceFor("fa"), "fa");
  assert.equal(espeakVoiceFor("en"), "en");
  assert.equal(espeakVoiceFor("de"), "fa");
  assert.equal(espeakVoiceFor(undefined), "fa");
});

test("espeak speak resolves {buf, contentType}; runs espeak-ng with the text as one argv (no shell)", async () => {
  const calls = [];
  const wav = Buffer.from("RIFF....WAVE");
  const speak = createEspeakSpeak({
    run: async (file, args, opts) => {
      calls.push({ file, args, opts });
      return wav;
    },
  });
  const out = await speak("سلام دنیا", "fa");
  assert.deepEqual(out, { buf: wav, contentType: "audio/wav" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "espeak-ng");
  assert.deepEqual(calls[0].args, ["-v", "fa", "-s", "165", "--stdout", "سلام دنیا"]);
  assert.equal(calls[0].opts.encoding, "buffer");
});

test("edge voice mapping: fa-IR Dilara (female) / en-US Ava neural names", () => {
  assert.equal(edgeCliVoiceFor("fa"), "fa-IR-DilaraNeural");
  assert.equal(edgeCliVoiceFor("en"), "en-US-AvaNeural");
  assert.equal(edgeCliVoiceFor("xx"), "fa-IR-DilaraNeural");
});

test("edge speak runs edge-tts CLI to a temp mp3 and resolves {buf, contentType: audio/mpeg}", async () => {
  const mp3 = Buffer.from("ID3....fake-mp3");
  const calls = [];
  const speak = createEdgeTtsSpeak({
    run: async (file, args, opts) => {
      calls.push({ file, args, opts });
      const at = args.indexOf("--write-media");
      assert.ok(at >= 0 && args[at + 1].endsWith(".mp3"), "--write-media mp3 path passed");
      fs.writeFileSync(args[at + 1], mp3);
      return Buffer.alloc(0);
    },
  });
  const out = await speak("سلام دنیا", "fa");
  assert.deepEqual(out, { buf: mp3, contentType: "audio/mpeg" });
  assert.equal(calls[0].file, "edge-tts");
  assert.deepEqual(calls[0].args.slice(0, 4), ["--voice", "fa-IR-DilaraNeural", "--text", "سلام دنیا"]);
});

test("missing binaries (ENOENT) are unavailable (null) for both engines; empty audio too", async () => {
  const enoent = async () => {
    throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  };
  assert.equal(await createEspeakSpeak({ run: enoent })("hello", "en"), null);
  assert.equal(await createEspeakSpeak({ run: async () => Buffer.alloc(0) })("سلام", "fa"), null);
  assert.equal(await createEdgeTtsSpeak({ run: enoent })("سلام", "fa"), null);
  assert.equal(await createEdgeTtsSpeak({ run: async () => Buffer.alloc(0) })("سلام", "fa"), null);
});

test("real engine failures propagate (HTTP layer turns them into 500, never a silent bad 200)", async () => {
  const boom = async () => {
    throw new Error("engine died");
  };
  await assert.rejects(() => createEspeakSpeak({ run: boom })("سلام", "fa"), /engine died/);
  await assert.rejects(() => createEdgeTtsSpeak({ run: boom })("سلام", "fa"), /engine died/);
});
