# Voice mode: hands-free voice chat on the user's device

Owner call (2026-12-12): the user drives the harness by voice from their
own device (e.g. while driving) — never server-side STT/TTS. Mic stays
open behind a wake word; the bot's every user-facing reply is read aloud;
the bot itself knows it is in voice mode and answers accordingly short.

Decisions (owner, 2026-12-12):
- STT/TTS engine: whichever is *better for Persian*. Evidence: Google
  fa-IR (what Chrome's SpeechRecognition uses) measures ~15–18% WER;
  local Whisper small/medium on spontaneous Persian measured 83–88% WER
  (large fine-tuned ~14% clean-read but multi-GB + heavy CPU). So:
  browser Web Speech API (`SpeechRecognition` + `speechSynthesis`),
  zero install, works Chrome/Edge/Safari; Firefox has TTS but no
  recognition (degrades to read-aloud-only with a clear notice). The
  controller takes injected adapters, so a local engine can replace the
  browser one later without touching the state machine.
- Confirmation is mandatory: hear → read back → user confirms by keyword
  → send. No auto-send.
- Read-aloud scope: only NEW finished user-facing replies (+ important
  error notices), never history/tool traffic. Repeat/prev/next replays.
- Active in both views (general + any bot tab), scoped to the current
  view's conversation.

## Loop (redesigned by owner, 2026-12-12 — simpler than the first draft)

**No wake word** (owner redesign 2026-12-12, second iteration):
enabling voice opens the mic and recording starts immediately →
**a few seconds of silence ends it** (the end word remains as an
instant shortcut) → readback speaks «درست شنیدم؟» + the draft →
**بله/yes sends, نه/no discards and re-prompts «از اول بگو»** and
records again. After sending/cancelling/answering, the loop returns
straight to recording. Talking over readback or bot speech barges in
with fresh speech (echoes of our own TTS are ignored). Defaults:
silence 4s (armed only once speech starts — an untouched mic waits
quietly), confirm window 10s (timeout keeps the draft for one-tap send).

## Пhrases (matched in both languages regardless of UI language)

Normalization first (lowercase, Arabic ي/ك/ة→ی/ک/ه, ZWNJ/diacritics/
punctuation removed), then substring match; the matched phrase is
stripped from the draft.

| Command | English | فارسی |
|---|---|---|
| start | `hey cenacle` | `هی سنک` (also سناکل/سیناکل/کناکل) |
| end | `end cenacle` | `تمام سنک` (also سناکل تمام…) |
| confirm | `ok cenacle`, `send cenacle` | `تأیید سنک`, `ارسال سنک` |
| cancel | `cancel cenacle` | `لغو سنک`, `کنسل سنک` |

Persian ASR (Google fa-IR) hears "cenacle" as «سنک» in practice (owner
prod report 2026-12-12), so سنک is a first-class bank token alongside
سناکل; fuzzy matching (joined/split/one-letter-off) remains as fallback.
English ASR likewise hears "cynical" (owner report) — also first-class
(`hey cynical` / `end cynical` / `ok cynical` / `cancel cynical`), since
it is edit-distance 4 from "cenacle" and fuzzy could never rescue it.

## State machine (client-side, `src/web/voice.js` VoiceSession)

`off → recording` on enable (draft accumulates finals; silence ends it)
`→ readback` (TTS asks + speaks the draft) `→ confirm`
(10s window: confirm→send, start→re-record, cancel→discard, end→re-read,
timeout→discard but keep the draft on screen for one-tap send).
While the bot's reply is being spoken (`speaking`), the start phrase is
a barge-in: stop TTS, start recording. In `idle` the start phrase may
carry the first words ("hey cenacle do X") — they become the draft head.
The loop returns to `idle` after every spoken reply (hands-free cycle).

## Bot awareness

`POST /api/voice-mode {on, lang}` persists `<data>/voice-mode.json`;
main and bot engines get `CENACLE_VOICE_FILE`. The director extension's
`before_agent_start` hook appends a voice paragraph per turn when on:
reply in the spoken language, 1–2 short plain sentences, no markdown/
lists/tables/code/emoji. Workers/red-team/merger never load that
extension and are unaffected. Voice sends carry `source:"voice"`
through `/api/prompt` and bot send (audit distinguishes them).

## UI

Header `voice` toggle (default off, persisted). The voice bar (only when
on): state line, live interim transcript, language select (فارسی/
English), controller `prev / repeat / next / stop`, draft preview with
send/discard buttons. Spoken text is markdown-stripped (code dropped),
capped (~1500 chars, "continued on screen"), and chunked for Chrome's
long-utterance cutoff. Recognition auto-restarts while on (Chrome ends
sessions); mic-permission denial stops the loop loudly in the bar.

## Acceptance checks

- [ ] Pure logic (`test/voice.test.js`): normalization/command detection
      across en+fa variants; phrase stripping; speech-text cleanup;
      speakable-message picking; navigator prev/next/repeat; full state
      machine walks (wake→record→readback→confirm→send, cancel, timeout,
      silence-end, barge-in, re-record) with fake adapters/timers.
- [ ] HTTP: `/api/voice-mode` GET/POST validation (400s), flag file;
      prompt/bot-send accept `source:"voice"` (invalid→400) and audit
      records it.
- [ ] Extension: `before_agent_start` appends the voice paragraph only
      when the flag file is on (fa/en), never otherwise.
- [ ] UI wiring strings: toggle/bar/controller/lang persisted under
      `cenacle:voice`; recognition/TTS adapters degrade with notices
      when APIs are missing (Firefox path).
- [ ] Deploy + live: endpoints answer on prod; owner manual check on
      their Chrome device (mic permission → "hey cenacle" → dictate →
      readback → "تأیید سناکل" → bot replies aloud) — sandbox has no
      microphone/TTS voices, so this step is the owner's.
