// Server-side hearing fallback: whisper.cpp transcribes one WAV clip.
//
// The browser prefers its own SpeechRecognition; this runs ONLY when
// that is missing or dead (Firefox has no SpeechRecognition at all,
// Brave's dies with a network error on every platform, some Safaris
// reject fa-IR — all probed or long-known 2026-12-12). The client
// records, segments by silence, sends 16kHz WAV; transcripts feed the
// same hear() path as browser finals, so the confirmation loop still
// guards every send.
//
// transcribe(wavBuffer, lang) -> text ("" for silence), or null when
// speech-to-text is unavailable (no model configured, whisper-cli
// binary missing). Real whisper failures throw (HTTP 500, never a
// fake empty transcript presented as success).
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function whisperLangFor(lang) {
  return lang === "en" ? "en" : "fa";
}

const defaultRun = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, opts, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

export function createWhisperTranscribe({
  binary = "whisper-cli",
  model = "",
  run = defaultRun,
  timeoutMs = 60_000,
  maxBuffer = 4 * 1024 * 1024,
  threads = 0,
} = {}) {
  return async function transcribe(wavBuffer, lang) {
    if (!model) return null; // not configured on this host: unavailable, not broken
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cenacle-stt-"));
    try {
      const inPath = path.join(dir, "in.wav");
      await fs.promises.writeFile(inPath, wavBuffer);
      // Transcript rides stdout (-nt: no timestamps, -np: no info prints).
      // (-of alone writes no file in this build — probed live 2026-12-12.)
      const args = ["-m", model, "-l", whisperLangFor(lang), "-f", inPath, "-nt", "-np"];
      if (threads > 0) args.push("-t", String(threads));
      let stdout;
      try {
        stdout = await run(binary, args, { encoding: "buffer", timeout: timeoutMs, maxBuffer });
      } catch (err) {
        if (err && err.code === "ENOENT") return null;
        throw err;
      }
      return Buffer.isBuffer(stdout) ? stdout.toString("utf8").trim() : String(stdout ?? "").trim();
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
