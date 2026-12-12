// Speech output engines for POST /api/tts. speak(text, lang) resolves
// { buf, contentType } audio, or null when that engine is unavailable
// on this host (binary missing / produced nothing). Real failures throw
// so the HTTP layer can answer 500 instead of a silent bad 200.
//
// Two engines, chained by the composition root (main.js):
//  1. createEdgeTtsSpeak — Microsoft's free neural voices (fa-IR
//     DilaraNeural) via the edge-tts CLI. Synthesis happens on
//     Microsoft's servers; this host only relays the mp3 bytes back
//     (one short-lived python process per utterance, no model, no
//     inference load). Browsers cannot call Edge directly: the service
//     requires an Origin header the WebSocket API cannot forge (403,
//     probed live 2026-12-12) — hence the relay.
//  2. createEspeakSpeak — espeak-ng last resort (robotic Persian, but
//     intelligible-ish monotone and always available offline).
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function espeakVoiceFor(lang) {
  return lang === "en" ? "en" : "fa";
}

export function edgeCliVoiceFor(lang) {
  return lang === "en" ? "en-US-AvaNeural" : "fa-IR-DilaraNeural";
}

const defaultRun = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, opts, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

export function createEspeakSpeak({
  binary = "espeak-ng",
  run = defaultRun,
  timeoutMs = 15_000,
  maxBuffer = 8 * 1024 * 1024,
} = {}) {
  return async function speak(text, lang) {
    let wav;
    try {
      wav = await run(binary, ["-v", espeakVoiceFor(lang), "-s", "165", "--stdout", String(text)], {
        encoding: "buffer",
        timeout: timeoutMs,
        maxBuffer,
      });
    } catch (err) {
      if (err && err.code === "ENOENT") return null; // no espeak-ng on this host: unavailable, not broken
      throw err;
    }
    const buf = Buffer.isBuffer(wav) ? wav : Buffer.from(wav || []);
    return buf.length ? { buf, contentType: "audio/wav" } : null;
  };
}

export function createEdgeTtsSpeak({
  binary = "edge-tts",
  run = defaultRun,
  timeoutMs = 30_000,
  maxBuffer = 8 * 1024 * 1024,
} = {}) {
  return async function speak(text, lang) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cenacle-edge-tts-"));
    try {
      const outPath = path.join(dir, "out.mp3");
      try {
        await run(
          binary,
          ["--voice", edgeCliVoiceFor(lang), "--text", String(text), "--write-media", outPath],
          { encoding: "buffer", timeout: timeoutMs, maxBuffer },
        );
      } catch (err) {
        if (err && err.code === "ENOENT") return null; // edge-tts not installed on this host
        throw err;
      }
      let buf;
      try {
        buf = await fs.promises.readFile(outPath);
      } catch (err) {
        if (err && err.code === "ENOENT") return null; // produced nothing (service refused)
        throw err;
      }
      return buf.length ? { buf, contentType: "audio/mpeg" } : null;
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
