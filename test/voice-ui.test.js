import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../src/web/${p}`, import.meta.url), "utf8");

test("voice UI: full-screen overlay with orb, caption and call controls", () => {
  const html = read("index.html");
  for (const id of ["voice-toggle", "voice-bar", "voice-orb", "voice-state", "voice-live", "voice-caption", "voice-lang", "voice-repeat", "voice-prev", "voice-next", "voice-stop", "voice-mute", "voice-end", "voice-draft-row", "voice-send-draft", "voice-discard-draft"]) {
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
  assert.match(app, /Recognition keeps stopping/); // retry exhaustion is loud, not silent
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
