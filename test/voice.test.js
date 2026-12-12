import test from "node:test";
import assert from "node:assert/strict";
import {
  ChunkSpeaker,
  MessageNavigator,
  SentenceStreamer,
  VoiceChatSession,
  VoiceSession,
  collectSpeakable,
  detectAnswer,
  detectCommand,
  downsampleFloat,
  floatPcmToWav,
  normalizeSpeech,
  splitCommand,
  splitForSpeech,
  stripCommands,
  stripForSpeech,
} from "../src/web/voice.js";

test("downsampleFloat: identity at same rate, box-average down, empty-safe", () => {
  const same = new Float32Array([0.1, -0.2, 0.3]);
  assert.equal(downsampleFloat(same, 16000), same); // untouched at 16k
  const down = downsampleFloat(new Float32Array([1, 1, 1, 0.5, 0.5, 0.5, -1, -1, -1]), 48000, 16000);
  assert.deepEqual([...down], [1, 0.5, -1]);
  assert.equal(downsampleFloat(new Float32Array(48000), 48000, 16000).length, 16000);
  assert.equal(downsampleFloat(new Float32Array(0), 48000, 16000).length, 0);
});

test("floatPcmToWav writes a valid 16-bit PCM WAV (header, clamping, rate)", () => {
  const wav = floatPcmToWav(new Float32Array([0, 0.5, -0.5, 2, -2]), 16000);
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const str = (o, n) => [...wav.slice(o, o + n)].map((c) => String.fromCharCode(c)).join("");
  assert.equal(str(0, 4), "RIFF");
  assert.equal(str(8, 4), "WAVE");
  assert.equal(dv.getUint32(4, true), 36 + 10);
  assert.equal(dv.getUint16(20, true), 1); // PCM
  assert.equal(dv.getUint16(22, true), 1); // mono
  assert.equal(dv.getUint32(24, true), 16000);
  assert.equal(dv.getUint32(28, true), 32000);
  assert.equal(dv.getInt16(44, true), 0);
  assert.equal(dv.getInt16(46, true), Math.round(0.5 * 0x7fff));
  assert.equal(dv.getInt16(48, true), Math.round(-0.5 * 0x8000));
  assert.equal(dv.getInt16(50, true), 0x7fff); // clamped
  assert.equal(dv.getInt16(52, true), -0x8000); // clamped
  assert.equal(floatPcmToWav(new Float32Array(0), 16000).length, 44); // silence-only still valid
});

test("normalizeSpeech unifies Arabic/Persian spellings and punctuation", () => {
  assert.equal(normalizeSpeech("هی سناکل!"), "هی سناکل");
  assert.equal(normalizeSpeech("هي كناكل"), "هی کناکل");
  assert.equal(normalizeSpeech("  Hey   CENACLE… "), "hey cenacle");
  assert.equal(normalizeSpeech("سلام‌به‌همه"), "سلامبههمه"); // ZWNJ removed
});

test("detectCommand finds en/fa wake phrases anywhere, earliest wins", () => {
  assert.equal(detectCommand("hey cenacle do it").command, "start");
  assert.equal(detectCommand("هی سناکل تست را ببین").command, "start");
  assert.equal(detectCommand("هي كناكل").command, "start"); // Arabic-script input
  assert.equal(detectCommand("حالا تمام سناکل").command, "end");
  assert.equal(detectCommand("please end cenacle now").command, "end");
  assert.equal(detectCommand("تأیید سناکل").command, "confirm");
  assert.equal(detectCommand("ok cenacle").command, "confirm");
  assert.equal(detectCommand("لغو سناکل").command, "cancel");
  assert.equal(detectCommand("just some ordinary dictation"), null);
  assert.equal(detectCommand("hey cenacle then end cenacle").command, "start");
  assert.equal(detectCommand(""), null);
});

test("detectCommand fuzzy-matches misheard wake phrases (fa/en variants)", () => {
  assert.equal(detectCommand("هیسناکل شروع کن").command, "start"); // no space
  assert.equal(detectCommand("هی سنا کل").command, "start"); // split token
  assert.equal(detectCommand("هی سناقل ببین").command, "start"); // 1-char substitution
  assert.equal(detectCommand("hey senacle do it").command, "start"); // en mishear
  assert.equal(detectCommand("hey canacle").command, "start");
  assert.equal(detectCommand("تمام سناقل").command, "end");
  assert.equal(detectCommand("ok senacle").command, "confirm");
  assert.equal(detectCommand("لغو سناقل").command, "cancel"); // fuzzy cenacle token after cancel prefix
});

test("detectCommand hears «سنک» — what Persian ASR actually emits for cenacle (prod, 2026-12-12)", () => {
  assert.equal(detectCommand("هی سنک").command, "start");
  assert.equal(detectCommand("هی سنک مشکل را درست کن").command, "start");
  assert.equal(detectCommand("تمام سنک").command, "end");
  assert.equal(detectCommand("تأیید سنک").command, "confirm");
  assert.equal(detectCommand("لغو سنک").command, "cancel");
  assert.equal(detectCommand("هی سینک").command, "start"); // سینک is within edit distance 1 of سنک — intentional rescue
});

test("detectCommand hears «cynical» — what English ASR emits for cenacle (owner prod report)", () => {
  assert.equal(detectCommand("hey cynical").command, "start");
  assert.equal(detectCommand("hey cynical do the thing").command, "start");
  assert.equal(detectCommand("end cynical").command, "end");
  assert.equal(detectCommand("ok cynical").command, "confirm");
  assert.equal(detectCommand("cancel cynical").command, "cancel");
  const f = fakeSession();
  f.session.enable("en");
  assert.equal(f.session.state, "recording"); // no wake word in the loop anymore
  f.session.hear({ text: "do it", final: true });
  assert.equal(f.session.draft, "do it");
});

test("enable starts recording immediately — no wake word in the loop (owner redesign)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "");
  f.session.hear({ text: "سلام دنیا", final: true });
  assert.equal(f.session.draft, "سلام دنیا");
});

test("detectCommand fuzzy does not fire on lookalikes without the prefix", () => {
  assert.equal(detectCommand("سنک را دیدم"), null); // سنک alone, no wake prefix
  assert.equal(detectCommand("هی سلام دنیا"), null);
  assert.equal(detectCommand("hey universe"), null);
  assert.equal(detectCommand("سناکل را دوست دارم"), null); // cenacle alone, no wake prefix
  assert.equal(detectCommand("من سناکل را دیدم"), null);
});

test("splitCommand/stripCommands remove the phrase from the original text", () => {
  const split = splitCommand("حالا تمام سناکل", "end");
  assert.equal(split.before.trim(), "حالا");
  assert.equal(split.after.trim(), "");
  assert.equal(stripCommands("hey cenacle fix it end cenacle"), "fix it");
  assert.equal(stripCommands("هی سناکل تست"), "تست");
});

test("stripForSpeech drops code/markdown and caps length", () => {
  const md = "# Title\n\n- **bold** item with [link](http://x)\n\n```js\nsecretCode()\n```\n\n`inline` done";
  const spoken = stripForSpeech(md);
  assert.match(spoken, /Title/);
  assert.match(spoken, /bold item with link/);
  assert.doesNotMatch(spoken, /secretCode/);
  assert.match(spoken, /inline done/);
  const long = stripForSpeech("word ".repeat(500), { maxChars: 100, continued: "…continued on screen" });
  assert.ok(long.length <= 130);
  assert.match(long, /continued on screen$/);
});

test("stripForSpeech also drops an unclosed code fence to end of text", () => {
  assert.equal(stripForSpeech("hello ```js\ncode forever"), "hello");
  assert.equal(stripForSpeech("```only code"), "");
});

test("interim end phrase finalizes recording immediately (smooth loop, owner report)", () => {
  const f = fakeSession();
  f.session.enable("en");
  f.session.hear({ text: "some words", final: true });
  f.session.hear({ text: "end cenacle", final: false });
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "Did I hear that right? some words");
});

test("«سنکل» is a first-class token (what fa ASR emits now, owner prod report)", () => {
  assert.equal(detectCommand("هی سنکل").command, "start");
  assert.equal(detectCommand("تمام سنکل").command, "end");
  assert.equal(detectCommand("تأیید سنکل").command, "confirm");
  assert.equal(detectCommand("لغو سنکل").command, "cancel");
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام دنیا", final: true });
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "سلام دنیا");
  f.session.hear({ text: "تمام سنکل", final: false });
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "درست شنیدم؟ سلام دنیا");
});

test("confirm spoken during readback sends immediately (no lost words)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "متن صوتی", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  assert.equal(f.session.state, "readback");
  f.session.hear({ text: "تأیید سنک", final: false }); // before TTS finishes
  assert.deepEqual(f.sent, ["متن صوتی"]);
});

test("confirm word while recording now just ends it (new loop always reviews)", () => {
  const f = fakeSession();
  f.session.enable("en");
  f.session.hear({ text: "my draft", final: true });
  f.session.hear({ text: "ok cenacle", final: true });
  assert.deepEqual(f.sent, []);
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "Did I hear that right? my draft");
});

test("splitForSpeech chunks long text into bounded pieces", () => {
  const chunks = splitForSpeech("One sentence here. Another one follows! " + "word ".repeat(120));
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 220, `chunk too long: ${c.length}`);
  assert.match(chunks.join(" "), /One sentence here/);
});

test("collectSpeakable picks new assistant text + error notices only, once", () => {
  const messages = [
    { id: "m1", role: "user", blocks: [{ kind: "text", text: "hi" }] },
    { id: "m2", role: "assistant", blocks: [
      { kind: "thinking", text: "secret thought" },
      { kind: "text", text: "hello user" },
      { kind: "tool", name: "bash", output: "noise" },
    ] },
    { id: "m3", role: "system", blocks: [{ kind: "notice", level: "error", text: "engine died" }, { kind: "notice", level: "info", text: "fyi" }] },
  ];
  const spoken = new Set();
  const first = collectSpeakable(messages, spoken);
  assert.deepEqual(first.map((i) => i.text), ["hello user", "engine died"]);
  assert.deepEqual(collectSpeakable(messages, spoken), []); // deduped
});

test("MessageNavigator prev/next/repeat clamp at the ends", () => {
  const nav = new MessageNavigator();
  assert.equal(nav.current(), null);
  nav.push("one");
  nav.push("two");
  nav.push("three");
  assert.equal(nav.current(), "three");
  assert.equal(nav.prev(), "two");
  assert.equal(nav.prev(), "one");
  assert.equal(nav.prev(), "one"); // clamped
  assert.equal(nav.next(), "two");
  assert.equal(nav.repeat(), "two");
});

// ---- VoiceSession state machine with fake adapters ----

function fakeSession(over = {}) {
  const timers = new Map();
  let seq = 0;
  const schedule = (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; };
  const unschedule = (h) => timers.delete(h);
  const fireTimers = () => { const fns = [...timers.values()].map((t) => t.fn); timers.clear(); fns.forEach((f) => f()); };
  const calls = [];
  const speak = (text, onend) => { calls.push({ text, onend }); };
  const endLastSpeech = () => { const c = calls[calls.length - 1]; c?.onend?.(); };
  const sent = [];
  const states = [];
  const session = new VoiceSession({
    speak,
    stopSpeak: () => calls.push({ stopped: true }),
    send: (t) => sent.push(t),
    onState: (s, info) => states.push({ s, ...info }),
    schedule,
    unschedule,
    silenceMs: 6000,
    confirmMs: 10000,
    ...over,
  });
  return { session, calls, sent, states, fireTimers, endLastSpeech, timers };
}

test("detectAnswer recognizes fa/en yes/no tokens anywhere in the utterance", () => {
  assert.equal(detectAnswer("بله").answer, "yes");
  assert.equal(detectAnswer("بله بفرست").answer, "yes");
  assert.equal(detectAnswer("نه").answer, "no");
  assert.equal(detectAnswer("yes").answer, "yes");
  assert.equal(detectAnswer("no thanks").answer, "no");
  assert.equal(detectAnswer("مشکل را درست کن"), null);
  assert.equal(detectAnswer(""), null);
});

test("full walk (new loop): enable records → silence ends → readback asks → بله sends → records again", () => {
  const f = fakeSession();
  f.session.enable("fa");
  assert.equal(f.session.state, "recording");
  f.session.hear({ text: "مشکل ورود را درست کن", final: true });
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "مشکل ورود را درست کن");
  f.fireTimers(); // a few seconds of silence end the recording
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "درست شنیدم؟ مشکل ورود را درست کن");
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.session.hear({ text: "بله", final: true });
  assert.deepEqual(f.sent, ["مشکل ورود را درست کن"]);
  assert.equal(f.calls.at(-1).text, "ارسال شد.");
  f.endLastSpeech();
  assert.equal(f.session.state, "recording"); // straight back to listening, no wake word
});

test("بله as interim sends; its trailing final must not re-enter as new dictation (owner report: loop breaks at confirm)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام تست", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.session.hear({ text: "بله", final: false }); // interim confirmation -> sends now
  assert.deepEqual(f.sent, ["سلام تست"]);
  assert.equal(f.session.state, "speaking"); // «ارسال شد.»
  f.session.hear({ text: "بله", final: true }); // trailing final of the SAME utterance
  assert.equal(f.session.state, "speaking"); // not a barge-in
  f.endLastSpeech();
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, ""); // and not sitting in the next draft either
});

test("بله during readback sends on interim; trailing final is not new dictation", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام تست", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  assert.equal(f.session.state, "readback");
  f.session.hear({ text: "بله", final: false });
  assert.deepEqual(f.sent, ["سلام تست"]);
  f.session.hear({ text: "بله", final: true });
  assert.equal(f.session.state, "speaking");
  f.endLastSpeech();
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "");
});

test("نه as interim in confirm re-records; trailing final نه is not dictated", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "متن اشتباه", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.session.hear({ text: "نه", final: false });
  assert.equal(f.calls.at(-1).text, "از اول بگو.");
  f.session.hear({ text: "نه", final: true });
  assert.equal(f.session.state, "speaking");
  f.endLastSpeech();
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "");
});

test("«نه» after readback discards and re-records from the prompt", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "متن اشتباه", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  assert.equal(f.session.state, "readback");
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.session.hear({ text: "نه", final: true });
  assert.deepEqual(f.sent, []);
  assert.equal(f.calls.at(-1).text, "از اول بگو.");
  f.endLastSpeech();
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "");
});

test("yes spoken during readback sends immediately", () => {
  const f = fakeSession();
  f.session.enable("en");
  f.session.hear({ text: "ship it", final: true });
  f.session.hear({ text: "end cenacle", final: true });
  assert.equal(f.session.state, "readback");
  f.session.hear({ text: "yes", final: false });
  assert.deepEqual(f.sent, ["ship it"]);
});

test("cancel in confirm discards and speaks cancelled, nothing sent", () => {
  const f = fakeSession();
  f.session.enable("en");
  f.session.hear({ text: "draft text", final: true });
  f.session.hear({ text: "end cenacle", final: true });
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.session.hear({ text: "cancel cenacle", final: true });
  assert.deepEqual(f.sent, []);
  assert.equal(f.calls.at(-1).text, "Cancelled.");
  f.endLastSpeech();
  assert.equal(f.session.state, "recording");
});

test("confirm timeout re-asks once (readback again), second timeout keeps draft for manual send", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام", final: true });
  f.session.hear({ text: "تمام سناکل", final: true });
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.fireTimers(); // first timeout: ask again instead of giving up (owner: answer window felt too short)
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "درست شنیدم؟ سلام");
  assert.deepEqual(f.sent, []);
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.fireTimers(); // second timeout: give up, keep draft
  assert.equal(f.calls.at(-1).text, "ارسال نشد.");
  f.endLastSpeech();
  assert.equal(f.session.state, "recording"); // back to listening right away
  assert.equal(f.session.lastDraft, "سلام");
  assert.equal(f.session.sendFromDraft(), true);
  assert.deepEqual(f.sent, ["سلام"]);
});

test("interim then its final does not duplicate the draft at silence-end (owner report: «سلام تست سلام تست»)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام تست", final: false }); // interim preview
  f.session.hear({ text: "سلام تست", final: true }); // same words, final
  f.fireTimers(); // silence ends the recording
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "درست شنیدم؟ سلام تست");
});

test("interim with no final still flushes into the draft at silence-end", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام تست", final: false });
  f.fireTimers();
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "درست شنیدم؟ سلام تست");
});

test("silence ends recording like the end phrase", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام دنیا", final: true });
  assert.equal(f.session.state, "recording");
  f.fireTimers();
  assert.equal(f.session.state, "readback");
  assert.equal(f.calls.at(-1).text, "درست شنیدم؟ سلام دنیا");
});

test("empty recording speaks the nothing-heard hint and resumes listening", () => {
  const f = fakeSession();
  f.session.enable("en");
  f.session.hear({ text: "end cenacle", final: true });
  assert.match(f.calls.at(-1).text, /didn't hear/i);
  f.endLastSpeech();
  assert.equal(f.session.state, "recording");
});

test("barge-in: speaking over readback starts fresh; echo of the readback is ignored", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "متن اول", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  assert.equal(f.session.state, "readback");
  f.session.hear({ text: "متن اول", final: true }); // mic echoing the TTS itself
  assert.equal(f.session.state, "readback");
  f.session.hear({ text: "صبر کن پیام جدید", final: true }); // the user, over the bot
  assert.ok(f.calls.some((c) => c.stopped), "TTS must be stopped");
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "صبر کن پیام جدید");
});

test("garbled mic echo of the readback is ignored, not re-dictated (owner report: echo loop grows the draft)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام چطوری خوبی صداتو میشنوی", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  assert.equal(f.session.state, "readback");
  f.session.hear({ text: "سلام چطوری خوبی صدامو میشنوی", final: true }); // speakers->mic garble
  assert.equal(f.session.state, "readback");
  assert.equal(f.session.draft, "سلام چطوری خوبی صداتو میشنوی");
});

test("pure «بله» still confirms during readback even when the draft itself contains بله", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "بله خریدم", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  assert.equal(f.session.state, "readback");
  f.session.hear({ text: "بله", final: false });
  assert.deepEqual(f.sent, ["بله خریدم"]);
});

test("echo landing in confirm is ignored; a real بله afterwards still sends", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام چطوری", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  f.session.hear({ text: "درست شنیدم سلام چطوری", final: true }); // readback echo
  assert.equal(f.session.state, "confirm");
  assert.deepEqual(f.sent, []);
  f.session.hear({ text: "بله", final: true });
  assert.deepEqual(f.sent, ["سلام چطوری"]);
});

test("readback echo landing in the next recording is dropped, not dictated (echo loop)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام چطوری خوبی", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  f.endLastSpeech();
  f.session.hear({ text: "بله", final: false });
  assert.deepEqual(f.sent, ["سلام چطوری خوبی"]);
  f.endLastSpeech(); // «ارسال شد.» done -> recording
  assert.equal(f.session.state, "recording");
  f.session.hear({ text: "درست شنیدم سلام چطوری خوبی", final: true }); // late TTS echo
  assert.equal(f.session.draft, "");
  f.session.hear({ text: "یه پیام واقعی جدید", final: true }); // real dictation unaffected
  assert.equal(f.session.draft, "یه پیام واقعی جدید");
});

test("the same words dictated long after the readback are kept (echo window expires)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام چطوری خوبی", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  f.endLastSpeech();
  f.session.hear({ text: "بله", final: false });
  f.endLastSpeech();
  assert.equal(f.session.state, "recording");
  f.session.lastSpokenAt = Date.now() - 20000; // readback was long ago
  f.session.hear({ text: "سلام چطوری خوبی", final: true });
  assert.equal(f.session.draft, "سلام چطوری خوبی");
});

test("barge-in while the bot reply is speaking: fresh speech wins, echo is ignored", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سوال اول", final: true });
  f.session.hear({ text: "تمام سنک", final: true });
  f.endLastSpeech();
  f.session.hear({ text: "بله", final: true }); // sent; ack is speaking now
  assert.equal(f.session.state, "speaking");
  f.session.hear({ text: "ارسال شد", final: true }); // echo of the ack
  assert.equal(f.session.state, "speaking");
  f.session.hear({ text: "پیام بعدی", final: true });
  assert.equal(f.session.state, "recording");
  assert.equal(f.session.draft, "پیام بعدی");
});

test("a bot reply arriving mid-recording is queued and spoken when speech frees up", () => {
  const f = fakeSession();
  f.session.enable("en");
  f.session.hear({ text: "my question", final: true });
  f.session.speakReply("the answer");
  assert.equal(f.session.state, "recording");
  assert.ok(!f.calls.some((c) => c.text === "the answer"));
  f.session.hear({ text: "end cenacle", final: true }); // readback of draft
  f.endLastSpeech(); // -> confirm
  f.fireTimers(); // first timeout -> re-ask readback
  f.endLastSpeech(); // -> confirm again
  f.fireTimers(); // second timeout -> notSent speech
  f.endLastSpeech(); // ack done -> pending reply speaks next
  assert.ok(f.calls.some((c) => c.text === "the answer"));
  f.endLastSpeech(); // reply done -> listening again
  assert.equal(f.session.state, "recording");
});

test("speakNow is refused while recording, works from confirm and returns there", () => {
  const f = fakeSession();
  f.session.enable("en");
  f.session.hear({ text: "q", final: true });
  assert.equal(f.session.speakNow("repeat this"), false);
  f.session.hear({ text: "end cenacle", final: true });
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm");
  assert.equal(f.session.speakNow("your draft was q"), true);
  f.endLastSpeech();
  assert.equal(f.session.state, "confirm"); // back to confirm after manual speak
});

test("recording interim preview is surfaced live (mic-alive diagnostic)", () => {
  const f = fakeSession();
  f.session.enable("fa");
  assert.equal(f.session.state, "recording");
  f.session.hear({ text: "هی سنا", final: false });
  assert.equal(f.session.state, "recording");
  assert.equal(f.states.at(-1).interim, "هی سنا");
  f.session.hear({ text: "سلام دنیا", final: true });
  assert.equal(f.session.draft, "سلام دنیا");
});

// ---- ChunkSpeaker: chunked speaking that can never hang ----

function fakeSpeaker() {
  const timers = new Map();
  let seq = 0;
  const schedule = (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; };
  const unschedule = (h) => timers.delete(h);
  const fireTimers = () => { const fns = [...timers.values()].map((t) => t.fn); timers.clear(); fns.forEach((f) => f()); };
  const spoken = [];
  const ends = [];
  let cancelled = 0;
  const speaker = new ChunkSpeaker({
    createUtterance: (chunk) => ({ text: chunk }),
    speakUtterance: (u, cbs) => { spoken.push(u.text); ends.push(cbs); },
    cancelAll: () => { cancelled += 1; },
    setTimer: schedule,
    clearTimer: unschedule,
    msPerChar: 100,
    minChunkMs: 1000,
  });
  return { speaker, spoken, ends, fireTimers, timers, cancelledCount: () => cancelled };
}

test("ChunkSpeaker speaks chunks in order and calls onend once at the end", () => {
  const f = fakeSpeaker();
  let done = 0;
  f.speaker.speak("One sentence. Another follows here!", () => { done += 1; });
  assert.deepEqual(f.spoken, ["One sentence."]);
  f.ends[0].onend();
  assert.deepEqual(f.spoken, ["One sentence.", "Another follows here!"]);
  f.ends[1].onend();
  assert.equal(done, 1);
  f.ends[1].onend(); // duplicate end events are ignored
  assert.equal(done, 1);
});

test("ChunkSpeaker watchdog advances when the platform drops the utterance silently (Android/Linux TTS)", () => {
  const f = fakeSpeaker();
  let done = 0;
  f.speaker.speak("First chunk here. Second chunk dropped.", () => { done += 1; });
  assert.equal(f.spoken.length, 1); // first chunk: platform never fires end/error
  f.fireTimers(); // watchdog fires
  assert.equal(f.spoken.length, 2); // moved on to the next chunk instead of hanging
  f.ends[1].onend();
  assert.equal(done, 1);
});

test("ChunkSpeaker singleChunkMaxChars speaks the whole text as one chunk (no per-sentence relay latency gaps)", () => {
  const spoken = [];
  const ends = [];
  const timers = new Map();
  let seq = 0;
  const speaker = new ChunkSpeaker({
    createUtterance: (chunk) => ({ text: chunk }),
    speakUtterance: (u, cbs) => { spoken.push(u.text); ends.push(cbs); },
    cancelAll: () => {},
    setTimer: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
    clearTimer: (id) => timers.delete(id),
    msPerChar: 100,
    minChunkMs: 1000,
    singleChunkMaxChars: 1500,
  });
  let done = 0;
  speaker.speak("درست شنیدم؟ سلام تست. ادامه متن اینجاست.", () => { done += 1; });
  assert.deepEqual(spoken, ["درست شنیدم؟ سلام تست. ادامه متن اینجاست."]);
  ends[0].onend();
  assert.equal(done, 1);
});

test("ChunkSpeaker cancel suppresses the pending onend forever", () => {
  const f = fakeSpeaker();
  let done = 0;
  f.speaker.speak("A long reply that gets interrupted.", () => { done += 1; });
  f.speaker.cancel();
  assert.equal(f.cancelledCount(), 1);
  f.ends[0].onend(); // late platform callback after cancel
  f.fireTimers();
  assert.equal(done, 0);
});

test("ChunkSpeaker: a throwing speakUtterance advances instead of hanging", () => {
  const timers = new Map();
  let seq = 0;
  let calls = 0;
  let done = 0;
  const speaker = new ChunkSpeaker({
    createUtterance: (chunk) => ({ text: chunk }),
    speakUtterance: () => { calls += 1; throw new Error("synthesis refused"); },
    cancelAll: () => {},
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, fn); return id; },
    clearTimer: (h) => timers.delete(h),
    msPerChar: 100,
    minChunkMs: 1000,
  });
  speaker.speak("One. Two.", () => { done += 1; });
  assert.equal(done, 1); // both chunks refused, still completes synchronously
  assert.equal(calls, 2);
});

// ---- SentenceStreamer + VoiceChatSession: realtime chat mode ----

test("SentenceStreamer emits only completed sentences from growing snapshot text", () => {
  const s = new SentenceStreamer();
  assert.deepEqual(s.push("m1", "Hello the"), []);
  assert.deepEqual(s.push("m1", "Hello there. How"), ["Hello there."]);
  assert.deepEqual(s.push("m1", "Hello there. How are you?"), ["How are you?"]);
  assert.deepEqual(s.flush(), []);
});

test("SentenceStreamer flush emits the tail; a new key or shrinking text resets", () => {
  const s = new SentenceStreamer();
  assert.deepEqual(s.push("m1", "First one. And a tail without end"), ["First one."]);
  assert.deepEqual(s.flush(), ["And a tail without end"]);
  assert.deepEqual(s.push("m2", "Fresh message here."), ["Fresh message here."]);
  assert.deepEqual(s.push("m2", "Short"), []); // new snapshot shorter than emitted -> restart, no boundary yet
  assert.deepEqual(s.flush(), ["Short"]);
});

function fakeChat({ busy = false } = {}) {
  const speakCalls = [];
  const speakEnds = [];
  const sent = [];
  const stops = [];
  const states = [];
  const session = new VoiceChatSession({
    speak: (text, onend) => { speakCalls.push(text); speakEnds.push(onend); },
    stopSpeak: () => stops.push(true),
    send: (text, opts) => sent.push([text, opts]),
    onState: (s, info) => states.push({ s, ...info }),
    isBusy: () => busy,
  });
  return { session, speakCalls, speakEnds, sent, stops, states, endSpeech: () => speakEnds.at(-1)?.() };
}

test("chat: final while listening sends immediately (no confirm), steer only when busy", () => {
  const f = fakeChat();
  f.session.enable();
  assert.equal(f.session.state, "listening");
  f.session.hearFinal("hello can you hear me");
  assert.deepEqual(f.sent, [["hello can you hear me", { steer: false }]]);
  assert.equal(f.session.state, "thinking");
  const g = fakeChat({ busy: true });
  g.session.enable();
  g.session.hearFinal("stop that");
  assert.deepEqual(g.sent, [["stop that", { steer: true }]]);
});

test("chat: final while thinking steers and stays thinking", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("first question");
  f.session.hearFinal("wait, also check the logs");
  assert.deepEqual(f.sent, [
    ["first question", { steer: false }],
    ["wait, also check the logs", { steer: true }],
  ]);
  assert.equal(f.session.state, "thinking");
});

test("chat: sentences speak in order; replyDone returns to listening", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("hi");
  f.session.speakReply("Hello there.");
  assert.equal(f.session.state, "speaking");
  f.session.speakReply("How can I help?");
  f.endSpeech();
  assert.deepEqual(f.speakCalls, ["Hello there.", "How can I help?"]);
  f.session.replyDone();
  f.endSpeech();
  assert.equal(f.session.state, "listening");
});

test("chat: real speech during speaking barges in (TTS stopped), echo partial/final ignored", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("tell me a story");
  f.session.speakReply("Once upon a time there was a brave knight.");
  assert.equal(f.session.state, "speaking");
  f.session.hearPartial("Once upon a time there was a brave knight"); // echo
  assert.equal(f.session.state, "speaking");
  f.session.hearFinal("Once upon a time there was a brave knight."); // echo final
  assert.equal(f.session.state, "speaking");
  assert.deepEqual(f.sent, [["tell me a story", { steer: false }]]);
  f.session.hearPartial("wait wait stop"); // the user actually interrupting
  assert.equal(f.session.state, "listening");
  assert.ok(f.stops.length >= 1, "TTS must be stopped on barge-in");
  f.session.hearFinal("wait wait stop, do not delete that file");
  assert.deepEqual(f.sent.at(-1), ["wait wait stop, do not delete that file", { steer: true }]);
  assert.equal(f.session.state, "thinking");
});

test("chat: replyDone with no sentences spoken does not stick in thinking", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("do a silent task");
  assert.equal(f.session.state, "thinking");
  f.session.replyDone(); // bot finished with nothing speakable
  assert.equal(f.session.state, "listening");
});

test("chat: one-char partial flicker does not barge in; real words do", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("tell me something");
  f.session.speakReply("A fairly long sentence is being spoken right now.");
  assert.equal(f.session.state, "speaking");
  f.session.hearPartial("w");
  assert.equal(f.session.state, "speaking");
  f.session.hearPartial("wait stop that");
  assert.equal(f.session.state, "listening");
});

test("chat: garbled English echo of the spoken sentence does not barge in", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("say something");
  f.session.speakReply("Hello, can you hear me clearly?");
  f.session.hearPartial("THE LOW CAN YOU HEAR ME"); // sherpa garble of the TTS echo
  assert.equal(f.session.state, "speaking");
  f.session.hearFinal("THE LOW CAN YOU HEAR ME");
  assert.equal(f.session.state, "speaking");
  assert.deepEqual(f.sent, [["say something", { steer: false }]]);
});

test("chat: echo of the PREVIOUS sentence landing during the next is ignored", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("two sentences please");
  f.session.speakReply("First sentence here.");
  f.session.speakReply("Second sentence follows.");
  f.endSpeech(); // first done, second now speaking
  assert.equal(f.session.state, "speaking");
  f.session.hearFinal("First sentence here."); // late echo of sentence 1
  assert.equal(f.session.state, "speaking");
  assert.deepEqual(f.sent, [["two sentences please", { steer: false }]]);
});

test("chat: disable stops speech/queue and ignores hearing", () => {
  const f = fakeChat();
  f.session.enable();
  f.session.hearFinal("hi");
  f.session.speakReply("Hello there.");
  f.session.disable();
  assert.equal(f.session.state, "idle");
  f.session.hearFinal("hello?");
  f.session.speakReply("still there?");
  assert.equal(f.sent.length, 1);
  assert.equal(f.speakCalls.length, 1);
});

test("disable from any state stops timers and speech and ignores hearing", () => {
  const f = fakeSession();
  f.session.enable("fa");
  f.session.hear({ text: "سلام", final: true });
  f.session.disable();
  assert.equal(f.session.state, "off");
  f.session.hear({ text: "hey cenacle again", final: true });
  assert.equal(f.session.state, "off");
  assert.deepEqual(f.sent, []);
});
