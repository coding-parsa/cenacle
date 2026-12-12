import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../src/web/${p}`, import.meta.url), "utf8");

test("voice UI: full-screen overlay with orb, caption and call controls", () => {
  const html = read("index.html");
  for (const id of ["voice-toggle", "voice-bar", "voice-orb", "voice-state", "voice-live", "voice-caption", "voice-lang", "voice-mode-dict", "voice-mode-chat", "voice-repeat", "voice-prev", "voice-next", "voice-stop", "voice-mute", "voice-end", "voice-draft-row", "voice-send-draft", "voice-discard-draft"]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /id="voice-bar" class="voice-overlay"/);
  assert.match(html, /value="fa"/);
  assert.match(html, /value="en"/);
});

test("voice wiring: session, recognition adapter, TTS adapter, persistence, flag sync", () => {
  const app = read("app.js");
  assert.match(app, /from "\.\/voice\.js"/);
  assert.match(app, /new VoiceSession\(/);
  assert.match(app, /webkitSpeechRecognition/);
  assert.match(app, /speechSynthesis/);
  assert.match(app, /cenacle:voice/);
  assert.match(app, /\/api\/voice-mode/);
  assert.match(app, /source: "voice"/);
  assert.match(app, /collectSpeakable/);
  assert.match(app, /mainSpokenPrimed/);
  assert.match(app, /spokenKeysBot\.clear\(\)/); // per-bot spoken keys don't leak across bot switches
  assert.match(app, /fallBackToRecorder\(\)/); // retry exhaustion moves hearing to the server — never silent, never fake-listening
  assert.match(app, /ChunkSpeaker/); // watchdog-guarded chunked TTS (dropped utterances can't hang the loop)
  assert.match(app, /primeSpeechSynthesis/); // gesture-unlock prime for Android TTS
  assert.match(app, /setTimeout\(ensureRecognition, 300\)/); // recognition start() failure retries instead of dying silently
  assert.match(app, /voiceschanged/); // wait for async voice loading before speaking
  assert.match(app, /stripForSpeech/);
  assert.match(app, /speakNow|stopSpeakingNow/);
  assert.match(app, /getElementById\("voice-end"\)/);
  assert.match(app, /getElementById\("voice-mute"\)/);
  assert.match(app, /currentCaption/);
  assert.match(app, /voiceMuted/);
  assert.match(app, /voiceEnabled && !modalAboveDrawerOpen\(\)/); // Escape yields to dialogs above
  assert.match(app, /classList\.toggle\("muted"/); // muted is a class, not a fake state
  assert.match(app, /voiceFocusables/); // Tab trap inside the overlay
  assert.match(app, /voiceDraftEl\.textContent = state === "confirm"/); // no duplicated draft text
  assert.match(app, /شنیدم:/); // idle caption shows what the mic hears
  assert.match(app, /\/api\/tts/); // server-voice fallback when the browser has no voice for the language (Linux Chrome has no fa voice — probed live)
  assert.match(app, /serverTts/);
  assert.doesNotMatch(app, /voices\.find\(\(v\) => v\.default\)/); // never read Persian with a German default voice
  assert.match(app, /\/api\/stt/); // server-hearing fallback when the browser has no working SpeechRecognition (Firefox/Brave/Safari)
  assert.match(app, /MediaRecorder/);
  assert.match(app, /startRecorderLoop/);
  assert.match(app, /language-not-supported/); // Safari rejecting fa-IR must fall back, not spin
  assert.match(app, /playOnDeviceAudio/); // neural voice synthesized ON the device (transformers.js + MMS fa, cached locally)
  assert.match(app, /playBestTts/); // tier chain: native > server relay (Edge neural via /api/tts) > on-device MMS > captions
  assert.match(app, /clearDownloadNotice/); // a finished model download clears its own progress notice
  assert.match(app, /sherpaCtx\.resume\(\)/); // ctx resumed explicitly: created after awaits it would start suspended (deaf)
  assert.match(app, /startSherpaLoop/); // sherpa-onnx on-device hearing tier (browser SR -> sherpa -> recorder)
  assert.match(app, /Shenava-Rizeh/); // Persian streaming model, fetched to this device at runtime
  assert.match(app, /\/sherpa\/sherpa-onnx-asr\.js/); // vendored WASM runtime (Apache-2.0)
  assert.match(app, /chunkSpeakerLong/); // server/on-device tiers speak ONE chunk (no per-sentence relay latency gaps)
  assert.doesNotMatch(app, /speech\.platform\.bing\.com/); // browsers can't set the Origin Edge requires (403) — the relay lives server-side
  assert.match(app, /mms-tts-fas/);
  assert.match(app, /@huggingface\/transformers@/);
});

test("voice wiring: dead speech service (network error) falls back to server hearing at once, never fake-listens", () => {
  // Probed live 2026-12-12 on the owner's laptop: Brave defines
  // webkitSpeechRecognition and captures the mic fine, but every SR
  // session dies in <1s with error "network" (its speech service is
  // unreachable/blocked), while Chrome on the same machine sustains
  // sessions and returns results. The adapter must stop the restart
  // loop (recognitionWanted off) and switch to the recorder/server
  // hearing path the moment it happens — instead of the bar claiming
  // "listening" over a dead recognizer, whatever browser this is.
  const app = read("app.js");
  assert.match(app, /event\.error === "network"/);
  assert.match(app, /با مدل روی دستگاه گوش می‌دهم|listening on this device/); // the notice says hearing moved on-device (sherpa)
  assert.match(app, /شنیدن جایگزین در دسترس نیست|Fallback hearing isn't available/); // and total failure still fails loud
});

test("voice CSS: full-screen overlay, animated orb, round controls", () => {
  const css = read("style.css");
  assert.match(css, /\.voice-overlay\s*\{[^}]*position:\s*fixed/s);
  assert.match(css, /\.voice-overlay\s*\{[^}]*inset:\s*0/s);
  assert.match(css, /\.voice-orb/);
  assert.match(css, /@keyframes voiceBreathe/);
  assert.match(css, /#voice-bar\[data-state="recording"\]/);
  assert.match(css, /#voice-bar\[data-state="speaking"\] \.orb-bars/);
  assert.match(css, /\.voice-btn\.voice-round/);
  assert.match(css, /\.voice-end/);
  assert.match(css, /#voice-bar\.muted \.voice-orb/);
  assert.match(css, /\.voice-live \{[^}]*max-height/s);
  assert.match(css, /prefers-reduced-motion/);
});
