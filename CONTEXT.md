# Cenacle — product context

## What this is
A director/worker harness over pi: the user talks to one director agent,
which breaks work into board cards; workers execute in per-card git
worktrees; a red team reviews; a merge train lands what passes. Specialist
bots are directors of their own repos; the main bot is the director of
directors. The user never needs to know git exists.

## Standing policies
- Free-first routing: cheap/free models first per tier, automatic failover
  on quota/provider death, task always continues.
- Resilience over elegance: crashes, restarts, dead providers and lost
  queues recover automatically; failures are loud, never silent.
- Every slice ships with edge-case attacks, not just happy-path tests
  (the owner's standing rule, also in AGENTS.md).

## Decisions log
- Chat IS the director (no separate director surface).
- Transcript follows delivery; queues are visible but not yet chat.
- Board resets (archived, never deleted) on new/switch session, refused
  while a card runs.
- Worker work is inspectable after the fact: per-card JSONL transcripts
  (worker-logs/) replay through ChatSession like chat history; the board
  shows live worker turn counts per card (2026-12-12).
- Provider gateway rejections of request history (tool-call id format,
  e.g. opencode-go 400s) get a plain-language notice next to the raw
  error; bounded-retry re-sends render as muted retry lines, never as
  fresh user bubbles (2026-12-12, from a prod incident).
- Everything is recorded in one audit trail (`<data>/audit/`, rotated
  JSONL: board/scheduler/worker/red-team/merge/chat/bot/wake events),
  readable on demand by the user (sidebar drawer, `GET /api/audit`) and
  by agents (`audit_recent`/`audit_search`); it is observability only —
  no decision reads it. Writes are best-effort and can never break the
  action recorded (2026-12-12).
- Chat is calm by default: board-wake messages and internal director
  tool rows are hidden behind a persisted `details` toggle (default
  off), and the director/bot reporting contract is: speak to the user
  only for a decision, a blocker, or finished work — briefly, never
  narrating tool traffic or pasting reports (2026-12-12).
- Voice mode runs entirely on the user's device (browser
  SpeechRecognition/speechSynthesis — chosen over local Whisper because
  Persian accuracy at feasible local sizes is far worse: browser fa-IR
  ~15–18% WER vs small-Whisper 83–88% on spontaneous Persian). No-wake
  loop (owner redesigns): mic opens on enable → silence ends recording
  → «درست شنیدم؟» + readback → بله sends / نه re-records; replies read
  aloud; TTS hardened with gesture-prime + per-chunk watchdog (some
  platforms drop utterances with no events — probed live); bot aware
  via the shared flag file + `before_agent_start` hook (2026-12-12).
- Run tools tell the truth about dispositions: a card that can never
  start (dead dependency) settles AND persists `blocked` naming the dep,
  and `board_run_*` report running vs queued-waiting (deps/scope/memory)
  instead of a bare "started" — a false "started" once sent the prod
  director into a polling + bash-diagnosis loop (2026-12-12).
