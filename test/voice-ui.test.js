import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../src/web/${p}`, import.meta.url), "utf8");

test("voice UI: toggle, bar, controller and language select are present", () => {
  const html = read("index.html");
  for (const id of ["voice-toggle", "voice-bar", "voice-state", "voice-live", "voice-lang", "voice-repeat", "voice-prev", "voice-next", "voice-stop", "voice-draft-row", "voice-send-draft", "voice-discard-draft"]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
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
  assert.match(app, /synth\.pending/); // TTS settle delay after cancel
  assert.match(app, /stripForSpeech/);
  assert.match(app, /speakNow|stopSpeakingNow/);
});

test("voice CSS: bar states and touch targets exist", () => {
  const css = read("style.css");
  assert.match(css, /#voice-bar/);
  assert.match(css, /#voice-bar\[data-state="recording"\]/);
  assert.match(css, /\.voice-btn/);
});
