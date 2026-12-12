import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createWhisperTranscribe } from "../src/app/stt.js";

const wavFileProducer = (transcript) => async (file, args) => {
  assert.equal(file, "whisper-cli");
  assert.ok(args.includes("-nt"), "no timestamps in transcript output");
  const fAt = args.indexOf("-f");
  assert.ok(fAt >= 0 && args[fAt + 1].endsWith(".wav"), "input wav path passed");
  assert.ok(fs.existsSync(args[fAt + 1]), "input wav exists on disk for the run");
  return transcript ?? "";
};

test("transcribe writes the wav, runs whisper-cli, and resolves the trimmed transcript", async () => {
  const transcribe = createWhisperTranscribe({ model: "/m/ggml-small-q5_1.bin", run: wavFileProducer("  سلام دنیا  \n") });
  assert.equal(await transcribe(Buffer.from("RIFF....WAVE"), "fa"), "سلام دنیا");
});

test("lang maps en->en and everything else->fa", async () => {
  const seen = [];
  const run = async (file, args) => {
    seen.push(args[args.indexOf("-l") + 1]);
    return "x";
  };
  const transcribe = createWhisperTranscribe({ model: "/m.bin", run });
  await transcribe(Buffer.from("RIFF"), "en");
  await transcribe(Buffer.from("RIFF"), "fa");
  await transcribe(Buffer.from("RIFF"), "de");
  assert.deepEqual(seen, ["en", "fa", "fa"]);
});

test("no model configured or missing binary -> null (unavailable, HTTP 501), never a crash", async () => {
  let ran = false;
  const noModel = createWhisperTranscribe({ model: "", run: async () => { ran = true; return ""; } });
  assert.equal(await noModel(Buffer.from("RIFF"), "fa"), null);
  assert.equal(ran, false);
  const noBinary = createWhisperTranscribe({
    model: "/m.bin",
    run: async () => {
      throw Object.assign(new Error("spawn whisper-cli ENOENT"), { code: "ENOENT" });
    },
  });
  assert.equal(await noBinary(Buffer.from("RIFF"), "fa"), null);
});

test("whisper producing no transcript resolves empty string (silence in, silence out)", async () => {
  const transcribe = createWhisperTranscribe({ model: "/m.bin", run: wavFileProducer(null) });
  assert.equal(await transcribe(Buffer.from("RIFF"), "fa"), "");
});

test("a real whisper failure throws (HTTP layer answers 500, not a fake empty transcript)", async () => {
  const transcribe = createWhisperTranscribe({
    model: "/m.bin",
    run: async () => {
      throw new Error("whisper-cli died");
    },
  });
  await assert.rejects(() => transcribe(Buffer.from("RIFF"), "fa"), /whisper-cli died/);
});
