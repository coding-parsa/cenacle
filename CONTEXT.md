# PiDesk Mini — product context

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
