// Voice mode logic (pure, DOM-free): wake-phrase detection, speech-text
// cleanup, speakable-message picking, reply navigation, and the
// VoiceSession state machine. The browser adapters (SpeechRecognition /
// speechSynthesis) live in app.js and feed this machine transcripts and
// send it speech callbacks — which is also what makes the whole flow
// testable in Node with fakes. See docs/specs/voice-mode.md.

export function normalizeSpeech(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/ة/g, "ه")
    .replace(/[أإ]/g, "ا")
    .replace(/ؤ/g, "و")
    .replace(/[\u064b-\u065f\u0670\u200c]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const RAW_PHRASES = {
  // «سنک» is what Persian ASR actually emits for "cenacle" (prod, owner
  // report 2026-12-12: "هی سنک می‌شنوه") — first-class phrase, not just fuzzy.
  start: ["hey cenacle", "hey cynical", "هی سناکل", "هی سیناکل", "هی کناکل", "هی سنک", "هی سنکل"],
  end: ["end cenacle", "end cynical", "تمام سناکل", "تمام سیناکل", "تمام کناکل", "سناکل تمام", "کناکل تمام", "پایان سناکل", "پایان کناکل", "تمام سنک", "سنک تمام", "پایان سنک", "تمام سنکل", "سنکل تمام", "پایان سنکل"],
  confirm: [
    "ok cenacle", "okay cenacle", "send cenacle", "ok cynical", "okay cynical", "send cynical",
    "تأیید سناکل", "تایید سناکل", "تأیید کناکل", "تایید کناکل",
    "ارسال سناکل", "ارسال کناکل", "باشه سناکل", "باشه کناکل",
    "تأیید سنک", "تایید سنک", "ارسال سنک", "باشه سنک",
    "تأیید سنکل", "تایید سنکل", "ارسال سنکل", "باشه سنکل",
  ],
  cancel: ["cancel cenacle", "cancel cynical", "لغو سناکل", "لغو کناکل", "کنسل سناکل", "کنسل کناکل", "لغو سنک", "کنسل سنک", "لغو سنکل", "کنسل سنکل"],
};

export const COMMAND_PHRASES = Object.fromEntries(
  Object.entries(RAW_PHRASES).map(([k, v]) => [k, v.map(normalizeSpeech)]),
);

// Original-text regexes with Arabic/Persian letter alternates, so a phrase
// can be located (and stripped) in the user's un-normalized transcript.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const charRe = (ch) =>
  ch === "ی" ? "[یي]" : ch === "ک" ? "[کك]" : ch === "ه" ? "[هة]" : ch === "أ" ? "[أإا]" : escapeRe(ch);
const phraseRegex = (raw) =>
  new RegExp(raw.trim().split(/\s+/).map((w) => [...w].map(charRe).join("")).join("\\s+"), "i");
const PHRASE_RES = Object.fromEntries(
  Object.entries(RAW_PHRASES).map(([k, v]) => [k, v.map(phraseRegex)]),
);

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

// «cynical» is what English ASR emits for "cenacle" (owner prod report):
// distance 4 from cenacle, so fuzzy alone would never rescue it — it is
// a first-class bank token, like «سنک» for Persian.
const CENACLE_TOKENS = ["cenacle", "cynical", "سناکل", "سیناکل", "کناکل", "سنک", "سنکل"];
const FUZZY_PREFIXES = {
  start: ["hey", "هی", "ای"],
  end: ["end", "تمام", "پایان"],
  confirm: ["ok", "okay", "send", "تایید", "ارسال", "باشه"],
  cancel: ["cancel", "لغو", "کنسل"],
};
const fuzzyCenacle = (tok) =>
  tok.length >= 4 && CENACLE_TOKENS.some((c) => Math.abs(c.length - tok.length) <= 1 && editDistance(tok, c) <= 1);

/** Fallback when exact matching misses: Persian ASR routinely writes the
 *  wake phrase joined ("هیسناکل"), split ("هی سنا کل"), or with a wrong
 *  letter ("سناقل", "senacle"). Compact substring first, then a fuzzy
 *  cenacle-token after a command prefix. The prefix is required — the
 *  name alone in dictation never triggers. */
function fuzzyDetect(norm) {
  const compact = norm.replace(/ /g, "");
  for (const [command, phrases] of Object.entries(COMMAND_PHRASES)) {
    for (const phrase of phrases) {
      const at = compact.indexOf(phrase.replace(/ /g, ""));
      if (at >= 0) return { command, phrase, index: at };
    }
  }
  const tokens = norm.split(" ");
  for (let i = 0; i < tokens.length - 1; i++) {
    if (!fuzzyCenacle(tokens[i + 1])) continue;
    for (const [command, prefixes] of Object.entries(FUZZY_PREFIXES)) {
      if (prefixes.includes(tokens[i])) return { command, phrase: `${tokens[i]} ${tokens[i + 1]}`, index: i };
    }
  }
  return null;
}

/** Earliest command phrase in the transcript (word-boundary matched,
 *  fuzzy fallback for misheard wake phrases). */
export function detectCommand(text) {
  const norm = normalizeSpeech(text);
  if (!norm) return null;
  const padded = ` ${norm} `;
  let best = null;
  for (const [command, phrases] of Object.entries(COMMAND_PHRASES)) {
    for (const phrase of phrases) {
      const at = padded.indexOf(` ${phrase} `);
      if (at >= 0 && (!best || at < best.index)) best = { command, phrase, index: at }; // at is in padded coords; only ordering matters
    }
  }
  return best || fuzzyDetect(norm);
}

/** Split original text around the first occurrence of a command phrase.
 *  At the same index the LONGEST match wins: «هی سنک» is a prefix of
 *  «هی سنکل», and stripping the short one would leave a stray «ل». */
export function splitCommand(text, command) {
  const raw = String(text ?? "");
  let best = null;
  for (const re of PHRASE_RES[command] || []) {
    const m = re.exec(raw);
    if (m && (!best || m.index < best.index || (m.index === best.index && m[0].length > best[0].length))) best = m;
  }
  if (!best) return null;
  return { before: raw.slice(0, best.index), after: raw.slice(best.index + best[0].length) };
}

export function stripCommands(text) {
  let out = String(text ?? "");
  for (const res of Object.values(PHRASE_RES)) {
    for (const re of res) out = out.replace(new RegExp(re.source, "gi"), " ");
  }
  return out.replace(/\s+/g, " ").trim();
}

/** Markdown → speakable plain text: code dropped, links → their text,
 *  tables flattened, emphasis markers gone, length capped. */
export function stripForSpeech(text, { maxChars = 1500, continued = "" } = {}) {
  let t = String(text ?? "");
  t = t
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/```[\s\S]*$/, " ") // unclosed fence: code to end of text is never speech
    .replace(/~~~[\s\S]*$/, " ");
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  t = t.replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  t = t.replace(/`([^`]*)`/g, "$1");
  t = t
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (/^\|?[\s:|-]+$/.test(trimmed) && trimmed.includes("-")) return " ";
      return trimmed
        .replace(/^#{1,6}\s*/, "")
        .replace(/^>\s?/, "")
        .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/\|/g, " ")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .replace(/\*/g, " ");
    })
    .join(" ");
  t = t.replace(/\s+/g, " ").trim();
  if (t.length > maxChars) {
    let cut = t.slice(0, maxChars);
    const sp = cut.lastIndexOf(" ");
    if (sp > maxChars * 0.6) cut = cut.slice(0, sp);
    t = `${cut.trim()} ${continued}`.trim();
  }
  return t;
}

/** Split long speech into utterance-sized chunks (Chrome truncates very
 *  long utterances): sentence-aware, then word-wrapped. */
export function splitForSpeech(text, maxChunk = 220) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return [];
  const pieces = flat.match(/[^.!?؟…]+[.!?؟…]*/g) || [flat];
  const chunks = [];
  for (const piece of pieces) {
    let rest = piece.trim();
    if (!rest) continue;
    while (rest.length > maxChunk) {
      let cut = rest.lastIndexOf(" ", maxChunk);
      if (cut < maxChunk * 0.4) cut = maxChunk;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
  }
  return chunks.filter(Boolean);
}

/** New speakable items from a message list: finished assistant text and
 *  error/warning notices. Keys are added to `spokenKeys` as they are
 *  picked, so each block is picked exactly once. */
export function collectSpeakable(messages, spokenKeys) {
  const out = [];
  for (const msg of messages || []) {
    (msg.blocks || []).forEach((block, bi) => {
      const key = `${msg.id}:${bi}`;
      if (spokenKeys.has(key)) return;
      let text = null;
      if (msg.role === "assistant" && block.kind === "text" && String(block.text || "").trim()) text = block.text;
      else if (block.kind === "notice" && (block.level === "error" || block.level === "warning") && String(block.text || "").trim()) text = block.text;
      if (text != null) {
        spokenKeys.add(key);
        out.push({ key, text });
      }
    });
  }
  return out;
}

/** Box-average downsample to the target rate (mic ctx rate -> 16kHz ASR).
 *  Identity (same array) when already at the target rate. */
export function downsampleFloat(buffer, fromRate, toRate = 16000) {
  if (!fromRate || fromRate === toRate) return buffer;
  const ratio = fromRate / toRate;
  const newLength = Math.round(buffer.length / ratio);
  const result = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
      accum += buffer[i];
      count++;
    }
    result[offsetResult] = count ? accum / count : 0;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

/** Float32 mono samples -> 16-bit PCM WAV bytes (for on-device TTS audio). */
export function floatPcmToWav(samples, sampleRate) {
  const rate = Math.max(1, Math.round(sampleRate || 16000));
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i] || 0));
    pcm[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
  }
  const buf = new ArrayBuffer(44 + pcm.byteLength);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  const wstr = (o, s) => {
    for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i);
  };
  wstr(0, "RIFF");
  dv.setUint32(4, 36 + pcm.byteLength, true);
  wstr(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  wstr(36, "data");
  dv.setUint32(40, pcm.byteLength, true);
  bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44);
  return bytes;
}

/**
 * Chunked speaking over an injected utterance driver, with a per-chunk
 * WATCHDOG: some platforms drop an utterance with no end/error event at
 * all (Android Chrome without a user gesture, Linux browsers with zero
 * voices parking the queue in "pending" — probed live 2026-12-12).
 * Without the watchdog the caller hangs in "speaking" forever and the
 * whole voice loop dies silently. With it, speech always terminates:
 * real end/error, the watchdog, or cancel().
 */
export class ChunkSpeaker {
  constructor({
    createUtterance,
    speakUtterance,
    cancelAll,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h),
    msPerChar = 140,
    minChunkMs = 2_500,
    singleChunkMaxChars = 0,
  } = {}) {
    this.createUtterance = createUtterance;
    this.speakUtterance = speakUtterance;
    this.cancelAll = cancelAll;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.msPerChar = msPerChar;
    this.minChunkMs = minChunkMs;
    this.singleChunkMaxChars = singleChunkMaxChars;
    this.token = 0;
  }

  speak(text, onend) {
    const token = ++this.token;
    const flat = String(text ?? "").trim();
    // Opt-in single-chunk mode (server/on-device tiers have no
    // long-utterance cutoff): one synthesized blob for the whole text
    // instead of a network round-trip per sentence.
    const chunks = flat && this.singleChunkMaxChars && flat.length <= this.singleChunkMaxChars ? [flat] : splitForSpeech(text);
    let i = 0;
    let finished = false;
    let watchdog = null;
    const clearWatch = () => {
      if (watchdog != null) {
        this.clearTimer(watchdog);
        watchdog = null;
      }
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      clearWatch();
      if (token === this.token) onend?.();
    };
    const next = () => {
      if (token !== this.token || finished) return;
      if (i >= chunks.length) {
        finish();
        return;
      }
      const chunk = chunks[i++];
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearWatch();
        next();
      };
      watchdog = this.setTimer(done, Math.max(this.minChunkMs, chunk.length * this.msPerChar));
      try {
        this.speakUtterance(this.createUtterance(chunk), { onend: done, onerror: done });
      } catch {
        done();
      }
    };
    next();
  }

  cancel() {
    this.token += 1;
    try {
      this.cancelAll?.();
    } catch {}
  }
}

/** Replay controller model: every spoken reply, newest current. */
export class MessageNavigator {
  constructor() {
    this.items = [];
    this.index = -1;
  }
  push(text) {
    this.items.push(String(text));
    this.index = this.items.length - 1;
    return this.current();
  }
  current() {
    return this.index >= 0 && this.index < this.items.length ? this.items[this.index] : null;
  }
  repeat() {
    return this.current();
  }
  prev() {
    if (this.index > 0) this.index -= 1;
    return this.current();
  }
  next() {
    if (this.index < this.items.length - 1) this.index += 1;
    return this.current();
  }
  get size() {
    return this.items.length;
  }
}

const TEXTS = {
  fa: {
    nothing: "چیزی نشنیدم. دوباره بگو.",
    cancelled: "لغو شد.",
    notSent: "ارسال نشد.",
    sent: "ارسال شد.",
    question: "درست شنیدم؟",
    again: "از اول بگو.",
  },
  en: {
    nothing: "I didn't hear anything. Say hey cenacle and speak.",
    cancelled: "Cancelled.",
    notSent: "Not sent.",
    sent: "Sent.",
    question: "Did I hear that right?",
    again: "Say it again.",
  },
};

// The confirmation loop's answers (owner redesign 2026-12-12): after the
// readback the user just says بله/yes to send or نه/no to re-record.
const YES_TOKENS = new Set(["بله", "آره", "اره", "درسته", "اوکی", "yes", "yeah", "yep", "ok", "okay", "correct", "right"]);
const NO_TOKENS = new Set(["نه", "خیر", "no", "nope"]);

/** Is this transcript just the mic hearing our own TTS? Exact substring
 *  first, then fuzzy token containment: SR garbles echo through the
 *  speakers (صداتو→صدامو), and a strict includes() lets it re-enter as
 *  dictation — the readback then re-speaks it and the loop grows the
 *  draft every cycle (owner report 2026-12-12). */
function isEchoOf(text, caption) {
  const heard = normalizeSpeech(text);
  const spoken = normalizeSpeech(caption || "");
  if (!heard || !spoken) return false;
  if (spoken.includes(heard) || heard.includes(spoken)) return true;
  const hToks = heard.split(" ").filter(Boolean);
  if (!hToks.length) return false;
  const sToks = spoken.split(" ");
  let matched = 0;
  for (const t of hToks) {
    if (sToks.includes(t) || sToks.some((s) => Math.abs(s.length - t.length) <= 1 && editDistance(t, s) <= 1)) matched += 1;
  }
  // Longer garbled echoes (far-field en: "THE LOW CAN YOU HEAR ME" for
  // "Hello, can you hear me clearly?" = 4/6) need the looser bound.
  return matched / hToks.length >= (hToks.length >= 4 ? 0.6 : 0.7);
}

/** Bare yes/no (≤2 tokens, all answer tokens): a person answering, never
 *  treated as echo — even when the readback text contains the same word. */
function isPureAnswer(text) {
  const toks = normalizeSpeech(text).split(" ").filter(Boolean);
  return toks.length > 0 && toks.length <= 2 && toks.every((t) => YES_TOKENS.has(t) || NO_TOKENS.has(t));
}

/** Earliest yes/no token in an utterance (confirm state only consults it). */
export function detectAnswer(text) {
  const norm = normalizeSpeech(text);
  if (!norm) return null;
  for (const tok of norm.split(" ")) {
    if (YES_TOKENS.has(tok)) return { answer: "yes", token: tok };
    if (NO_TOKENS.has(tok)) return { answer: "no", token: tok };
  }
  return null;
}

const joinSpace = (a, b) => [String(a || "").trim(), String(b || "").trim()].filter(Boolean).join(" ");

/**
 * Hands-free conversation state machine. Adapters are injected:
 * speak(text, onend), stopSpeak(), send(text). Transcripts arrive via
 * hear({text, final}); replies to speak via speakReply().
 */
export class VoiceSession {
  constructor({
    speak = (text, onend) => onend?.(),
    stopSpeak = () => {},
    send = () => {},
    onState = () => {},
    lang = "fa",
    confirmMs = 20_000,
    silenceMs = 4_000, // a few seconds of silence ends the recording (owner redesign)
    schedule = (fn, ms) => setTimeout(fn, ms),
    unschedule = (h) => clearTimeout(h),
  } = {}) {
    this.speakCb = speak;
    this.stopSpeakCb = stopSpeak;
    this.sendCb = send;
    this.onStateCb = onState;
    this.lang = lang === "en" ? "en" : "fa";
    this.confirmMs = confirmMs;
    this.silenceMs = silenceMs;
    this.schedule = schedule;
    this.unschedule = unschedule;
    this.state = "off";
    this.draft = "";
    this.interim = "";
    this.lastDraft = "";
    this.pendingReply = null;
    this.speakingText = "";
    this.confirmReasks = 0;
    this.consumedConfirm = null;
    this.lastSpokenText = "";
    this.lastSpokenAt = 0;
    this.spokenHistory = [];
    this.token = 0;
    this.silenceH = null;
    this.confirmH = null;
  }

  #emit() {
    this.onStateCb(this.state, { draft: this.draft, lastDraft: this.lastDraft, interim: this.interim });
  }
  #setState(state) {
    this.state = state;
    this.#emit();
  }
  #clearSilence() {
    if (this.silenceH != null) this.unschedule(this.silenceH);
    this.silenceH = null;
  }
  #clearConfirm() {
    if (this.confirmH != null) this.unschedule(this.confirmH);
    this.confirmH = null;
  }
  /** Was this exact utterance just consumed as a yes/no/command answer? */
  #isConsumed(raw) {
    const c = this.consumedConfirm;
    return Boolean(c && Date.now() - c.at < 5000 && normalizeSpeech(raw) === c.norm);
  }
  /** Recent TTS echo (speakers -> mic -> SR)? Bare yes/no never counts:
   *  a person answering «بله» is not the readback hearing itself.
   *  Checks a short history (the readback text, then «ارسال شد» —
   *  a single slot would forget the readback by the time its echo lands). */
  #isRecentEcho(raw) {
    if (!this.lastSpokenAt || Date.now() - this.lastSpokenAt >= 15000) return false;
    if (isPureAnswer(raw)) return false;
    return this.spokenHistory.some((h) => Date.now() - h.at < 15000 && isEchoOf(raw, h.text));
  }
  #speak(text, after) {
    const token = ++this.token;
    this.speakingText = text;
    this.lastSpokenText = text;
    this.lastSpokenAt = Date.now();
    this.spokenHistory.push({ text, at: this.lastSpokenAt });
    if (this.spokenHistory.length > 4) this.spokenHistory.shift();
    this.speakCb(text, () => {
      if (token !== this.token || this.state === "off") return;
      this.speakingText = "";
      after?.();
    });
  }
  #stopSpeaking() {
    this.token += 1;
    try {
      this.stopSpeakCb();
    } catch {}
  }

  enable(lang) {
    if (lang) this.lang = lang === "en" ? "en" : "fa";
    // No wake word in the loop (owner redesign): enabling opens the mic
    // and recording starts immediately; silence ends it.
    this.#enterRecording("");
  }
  setLang(lang) {
    this.lang = lang === "en" ? "en" : "fa";
  }
  disable() {
    this.#clearSilence();
    this.#clearConfirm();
    this.#stopSpeaking();
    this.draft = "";
    this.interim = "";
    this.pendingReply = null;
    this.#setState("off");
  }

  #armSilence() {
    this.#clearSilence();
    // Empty recording never arms: an idle mic must wait quietly, not nag
    // "I heard nothing" every few seconds forever.
    if (!this.draft && !this.interim) return;
    this.silenceH = this.schedule(() => {
      this.silenceH = null;
      if (this.state === "recording") this.#finalize();
    }, this.silenceMs);
  }
  #armConfirm() {
    this.#clearConfirm();
    this.confirmH = this.schedule(() => {
      this.confirmH = null;
      if (this.state !== "confirm") return;
      if (this.confirmReasks < 1) {
        // First timeout: ask again (re-read) instead of giving up — the
        // answer window felt too short in prod use (owner report).
        this.confirmReasks += 1;
        this.#setState("readback");
        this.#speak(`${TEXTS[this.lang].question} ${this.draft}`, () => {
          if (this.state !== "readback") return;
          this.#setState("confirm");
          this.#armConfirm();
        });
        return;
      }
      this.lastDraft = this.draft;
      this.draft = "";
      this.interim = "";
      this.#setState("speaking");
      this.#speak(TEXTS[this.lang].notSent, () => this.#resumeListening());
    }, this.confirmMs);
  }
  #enterRecording(initial = "") {
    this.#clearSilence();
    this.#clearConfirm();
    this.draft = String(initial || "").trim();
    this.interim = "";
    this.#setState("recording");
    this.#armSilence();
  }
  /** Resting state is "recording" now (no wake word): after speech
   *  finishes, flush a queued bot reply first, then open the mic again. */
  #resumeListening() {
    this.#clearSilence();
    this.#clearConfirm();
    this.interim = "";
    if (this.pendingReply) {
      const text = this.pendingReply;
      this.pendingReply = null;
      this.speakReply(text);
      return;
    }
    this.#enterRecording("");
  }
  #finalize() {
    this.#clearSilence();
    if (this.interim && !detectCommand(this.interim)) this.draft = joinSpace(this.draft, this.interim);
    this.interim = "";
    const text = this.draft.trim();
    if (!text) {
      this.#setState("speaking");
      this.#speak(TEXTS[this.lang].nothing, () => this.#resumeListening());
      return;
    }
    this.draft = text;
    this.lastDraft = text;
    this.confirmReasks = 0;
    this.#setState("readback");
    this.#speak(`${TEXTS[this.lang].question} ${text}`, () => {
      if (this.state !== "readback") return;
      this.#setState("confirm");
      this.#armConfirm();
    });
  }
  #doSend() {
    this.#clearSilence();
    this.#clearConfirm();
    const text = (this.draft || "").trim();
    this.draft = "";
    this.lastDraft = "";
    this.interim = "";
    if (text) this.sendCb(text);
    this.#setState("speaking");
    this.#speak(TEXTS[this.lang].sent, () => this.#resumeListening());
  }
  /** «نه/no»: throw the draft away, prompt, and record again from scratch. */
  #reRecord() {
    this.#clearSilence();
    this.#clearConfirm();
    this.#stopSpeaking();
    this.lastDraft = this.draft || this.lastDraft;
    this.draft = "";
    this.interim = "";
    this.#setState("speaking");
    this.#speak(TEXTS[this.lang].again, () => this.#enterRecording(""));
  }
  #cancelFlow() {
    this.#clearSilence();
    this.#clearConfirm();
    this.#stopSpeaking();
    this.lastDraft = this.draft || this.lastDraft;
    this.draft = "";
    this.interim = "";
    this.#setState("speaking");
    this.#speak(TEXTS[this.lang].cancelled, () => this.#resumeListening());
  }

  /** A finished bot reply to read aloud. Queued while the user is busy
   *  recording/confirming; replaces current speech when already speaking. */
  speakReply(text) {
    const t = String(text || "").trim();
    if (!t || this.state === "off") return false;
    if (this.state === "speaking") {
      this.#stopSpeaking();
      this.#speak(t, () => this.#resumeListening());
    } else {
      this.pendingReply = t;
    }
    return true;
  }

  /** Controller-driven replay (repeat/prev/next). Refused mid-recording
   *  and during readback; from confirm it returns to confirm afterwards. */
  speakNow(text) {
    const t = String(text || "").trim();
    if (!t || this.state === "off" || this.state === "recording" || this.state === "readback") return false;
    if (this.state === "confirm") {
      this.#clearConfirm();
      this.#setState("speaking");
      this.#speak(t, () => {
        if (this.state !== "speaking") return;
        this.#setState("confirm");
        this.#armConfirm();
      });
      return true;
    }
    return this.speakReply(t);
  }

  stopSpeakingNow() {
    if (this.state === "speaking") {
      this.#stopSpeaking();
      this.#resumeListening();
    } else if (this.state === "readback") {
      this.#stopSpeaking();
      this.#setState("confirm");
      this.#armConfirm();
    }
  }

  /** Manual send of the retained draft (after a confirm timeout). */
  sendFromDraft() {
    if (this.state === "readback" || this.state === "speaking" || this.state === "off") return false;
    const text = (this.draft || this.lastDraft || "").trim();
    if (!text) return false;
    this.draft = text;
    this.lastDraft = "";
    this.#doSend();
    return true;
  }
  discardDraft() {
    const had = Boolean(this.draft || this.lastDraft);
    this.draft = "";
    this.lastDraft = "";
    this.interim = "";
    if (this.state === "confirm") {
      this.#clearConfirm();
      this.#resumeListening();
    } else {
      this.#emit();
    }
    return had;
  }

  hear({ text, final = false } = {}) {
    if (this.state === "off") return;
    const raw = String(text ?? "");
    if (!raw.trim()) return;
    const det = detectCommand(raw);
    const ans = detectAnswer(raw);
    const split = det ? splitCommand(raw, det.command) : null;
    const after = split ? split.after.trim() : "";

    if (this.state === "recording" && !det) {
      if (final) {
        // A final supersedes its interim — else #finalize re-appends it
        // («سلام تست سلام تست»). A consumed confirmation's trailing
        // final and recent TTS echo are dropped entirely (they would
        // otherwise be re-read and grow the loop, owner report).
        this.draft = this.#isConsumed(raw) || this.#isRecentEcho(raw) ? this.draft : joinSpace(this.draft, raw);
        this.interim = "";
      } else this.interim = raw;
      this.#armSilence();
      this.#emit();
      return;
    }
    if (this.state === "recording") this.interim = raw;

    // An answer/command heard in readback/confirm is CONSUMED by the
    // state machine below. Remember it: its trailing final (SR sends
    // interim first, final after) must not re-enter as new dictation
    // in the speaking/recording states that follow (owner report:
    // saying بله read back «درست شنیدم؟ بله» instead of sending).
    if ((this.state === "readback" || this.state === "confirm") && (ans || det)) {
      this.consumedConfirm = { norm: normalizeSpeech(raw), at: Date.now() };
    }

    switch (this.state) {
      case "recording":
        // Commands act on interim results too: waiting for the final made
        // the end word feel dead (owner prod report). A following final
        // lands in readback/confirm state and is simply ignored there.
        if (det.command === "end") {
          this.draft = joinSpace(this.draft, split?.before || "");
          this.#finalize();
        } else if (det.command === "confirm") {
          // The confirm word while recording just ends it like the end
          // word — the readback + yes/no always happens (new loop).
          this.draft = joinSpace(this.draft, split?.before || "");
          this.#finalize();
        } else if (det.command === "cancel") {
          this.#cancelFlow();
        } else {
          // No wake word anymore: a start phrase mid-dictation is just
          // more dictation.
          this.draft = joinSpace(this.draft, raw);
          this.interim = "";
          this.#armSilence();
          this.#emit();
        }
        return;
      case "readback": {
        if (!isPureAnswer(raw) && isEchoOf(raw, this.speakingText)) return; // mic hearing our own TTS (bare بله/نه still counts as the user)
        if (ans?.answer === "yes") {
          this.#stopSpeaking();
          this.#doSend();
        } else if (ans?.answer === "no") {
          this.#reRecord();
        } else if (det?.command === "cancel") {
          this.#cancelFlow();
        } else if (det?.command === "confirm") {
          // Said while we were still reading it back: send now, don't
          // make the user repeat themselves into the confirm window.
          this.#stopSpeaking();
          this.#doSend();
        } else if (final) {
          // Talking over the readback with new speech: fresh recording
          // (a leftover wake phrase is stripped when present).
          this.#stopSpeaking();
          this.pendingReply = null;
          this.#enterRecording(det?.command === "start" && split ? after : raw);
        }
        return;
      }
      case "confirm":
        if (this.#isRecentEcho(raw)) return; // readback echo drifting in late — not an answer
        if (det?.command === "confirm" || ans?.answer === "yes") this.#doSend();
        else if (ans?.answer === "no") this.#reRecord();
        else if (det?.command === "cancel") this.#cancelFlow();
        else if (det?.command === "end") {
          this.#clearConfirm();
          this.#setState("readback");
          this.#speak(`${TEXTS[this.lang].question} ${this.draft}`, () => {
            if (this.state !== "readback") return;
            this.#setState("confirm");
            this.#armConfirm();
          });
        }
        return;
      case "speaking":
        // Barge-in without a wake word: any final that is not an echo of
        // our own speech starts a fresh recording over the bot's voice —
        // except answers/commands (just consumed as confirmation; their
        // trailing final lands here) and the consumed utterance itself.
        // A start phrase still barges in.
        if (final && !isEchoOf(raw, this.speakingText) && !ans && !(det && det.command !== "start") && !this.#isConsumed(raw)) {
          this.#stopSpeaking();
          this.pendingReply = null;
          this.#enterRecording(det?.command === "start" && split ? after : raw);
        }
        return;
      default:
        return;
    }
  }
}

// ---- Realtime chat mode (no confirm loop) ------------------------------
// Owner call (2026-12-12): English-first hands-free conversation — talk,
// the bot answers and speaks sentence-by-sentence as it streams, and
// talking over it interrupts (barge-in) and steers. Dictation mode above
// (readback + بله/نه confirm) stays for Persian/accuracy-critical sends;
// this machine is the fast path: hear final -> send immediately.

/** Emits newly completed sentences from a growing cumulative text
 *  (streaming reply snapshots). Keyed per message; a new key or a
 *  shrinking snapshot resets. flush() emits the unterminated tail. */
export class SentenceStreamer {
  constructor() {
    this.key = null;
    this.emittedUpTo = 0;
    this.lastText = "";
  }
  reset(key) {
    this.key = key;
    this.emittedUpTo = 0;
    this.lastText = "";
  }
  push(key, fullText) {
    if (key !== this.key) this.reset(key);
    const text = String(fullText || "");
    if (text.length < this.emittedUpTo) this.emittedUpTo = 0;
    this.lastText = text;
    let boundary = -1;
    for (let i = this.emittedUpTo; i < text.length; i++) {
      if (".!?؟…".includes(text[i])) {
        const next = text[i + 1];
        if (next === undefined || /\s/.test(next)) boundary = i + 1;
      }
    }
    if (boundary <= this.emittedUpTo) return [];
    const chunk = text.slice(this.emittedUpTo, boundary).trim();
    this.emittedUpTo = boundary;
    return chunk ? [chunk] : [];
  }
  flush() {
    const from = Math.min(this.emittedUpTo, this.lastText.length);
    const rest = this.lastText.slice(from).trim();
    this.emittedUpTo = this.lastText.length;
    return rest ? [rest] : [];
  }
}

/** Realtime conversation loop: listening -> (final) -> thinking ->
 *  speaking reply sentences -> listening. Talking over speech stops
 *  it and the new final steers. Echo of our own TTS is ignored. */
export class VoiceChatSession {
  constructor({ speak = (t, onend) => onend?.(), stopSpeak = () => {}, send = () => {}, onState = () => {}, isBusy = () => false } = {}) {
    this.speakCb = speak;
    this.stopSpeakCb = stopSpeak;
    this.sendCb = send;
    this.onStateCb = onState;
    this.isBusy = isBusy;
    this.state = "idle";
    this.partial = "";
    this.speakQueue = [];
    this.speakingText = "";
    this.speakingCurrent = false;
    this.replyFinished = false;
    this.bargedIn = false;
    this.prevSpokenText = "";
    this.token = 0;
  }
  #emit() {
    this.onStateCb(this.state, { partial: this.partial });
  }
  #setState(state) {
    this.state = state;
    this.#emit();
  }
  #stopSpeaking() {
    this.token += 1;
    this.speakingCurrent = false;
    this.speakingText = "";
    this.stopSpeakCb();
  }
  enable() {
    this.partial = "";
    this.speakQueue = [];
    this.replyFinished = false;
    this.#setState("listening");
  }
  disable() {
    this.#stopSpeaking();
    this.speakQueue = [];
    this.partial = "";
    this.#setState("idle");
  }
  #isEcho(raw) {
    return isEchoOf(raw, this.speakingText) || (this.prevSpokenText !== "" && isEchoOf(raw, this.prevSpokenText));
  }
  hearPartial(text) {
    const raw = String(text ?? "").trim();
    if (this.state === "idle" || !raw) return;
    if (this.state === "speaking") {
      if (raw.length < 3) return; // one-char hypothesis flicker is not an interruption
      if (!isPureAnswer(raw) && this.#isEcho(raw)) return; // our own TTS coming back
      this.#stopSpeaking();
      this.speakQueue = [];
      this.partial = raw;
      this.bargedIn = true; // the bot is still mid-reply: its next final steers
      this.#setState("listening");
      return;
    }
    this.partial = raw;
    this.#emit();
  }
  hearFinal(text) {
    const raw = String(text ?? "").trim();
    if (!raw || this.state === "idle") return;
    if (this.state === "speaking" && !isPureAnswer(raw) && this.#isEcho(raw)) return;
    const prev = this.state;
    if (prev === "speaking") {
      this.#stopSpeaking();
      this.speakQueue = [];
    }
    this.partial = "";
    this.replyFinished = false;
    const steer = this.bargedIn || prev !== "listening" || this.isBusy();
    this.bargedIn = false;
    this.sendCb(raw, { steer });
    this.#setState("thinking");
  }
  /** One finished sentence of the bot's reply, in stream order. */
  speakReply(sentence) {
    const t = String(sentence || "").trim();
    if (!t || this.state === "idle") return false;
    this.speakQueue.push(t);
    this.#pump();
    return true;
  }
  /** The bot's reply stream ended (turn settled). */
  replyDone() {
    this.replyFinished = true;
    if ((this.state === "speaking" || this.state === "thinking") && !this.speakingCurrent && !this.speakQueue.length) this.#setState("listening");
  }
  #pump() {
    if (this.state === "idle" || this.speakingCurrent) return;
    const next = this.speakQueue.shift();
    if (!next) {
      if (this.state === "speaking" && this.replyFinished) this.#setState("listening");
      return;
    }
    this.speakingCurrent = true;
    this.speakingText = next;
    if (this.state === "thinking" || this.state === "listening") this.#setState("speaking");
    const tok = this.token;
    this.speakCb(next, () => {
      if (tok !== this.token || this.state === "idle") return;
      this.speakingCurrent = false;
      this.prevSpokenText = this.speakingText;
      this.speakingText = "";
      this.#pump();
    });
  }
}
