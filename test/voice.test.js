import test from "node:test";
import assert from "node:assert/strict";
import {
  ChunkSpeaker,
  MessageNavigator,
  VoiceSession,
  collectSpeakable,
  detectAnswer,
  detectCommand,
  normalizeSpeech,
  splitCommand,
  splitForSpeech,
  stripCommands,
  stripForSpeech,
} from "../src/web/voice.js";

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
