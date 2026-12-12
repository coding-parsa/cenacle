# Parallelism: no fixed cap, auto-start, resume after restart

Owner call (2026-12-12): a hard-coded numeric concurrency cap (the old
default of 3) is meaningless — parallelism is bounded by each card's own
constraints (deps merged, no scope overlap with a running card), not by a
magic number. Reach the highest parallelism the workload allows.

## Behavior

- **No default numeric cap.** The scheduler starts every runnable card
  (deps merged + scope free) as soon as it becomes runnable, whether or not
  anyone explicitly enqueued it. `board_run_card`/`board_run_many` stay as
  idempotent explicit triggers (and return the execution promise), but a
  director forgetting a card in `run_many` no longer strands it: `queued`
  means "ready", and ready cards run.
- **Memory admission instead of a count.** Before starting a worker the
  scheduler checks available memory (Linux `MemAvailable`, else
  `os.freemem()`), estimating one worker at `perWorkerBytes` (default
  256 MiB — a pi worker is ~115 MiB RSS, so this carries headroom).
  Effective capacity = floor(available / perWorkerBytes), at least 1 for
  progress. When memory is tight the scheduler simply waits and re-checks
  on the next completion / periodic pump tick in main. A probe reading of
  0 means "exhausted" (capacity 1, serial progress); only a
  throwing/garbage probe is treated as unlimited, never as a blocker.
  Attack-pass additions: enqueue of an unknown card settles `failed` and
  a vanished dep settles `blocked` (neither can hang a caller) — and a
  dead-dep settle is now also persisted as `blocked` on the board naming
  the dependency (2026-12-12 prod incident: t8/t9 sat `queued` forever
  while the run tools claimed "started", sending the director into a
  polling loop). Every pump also sweeps ALL queued cards (enqueued or
  not) for dead deps and persists the block — exactly once under pump
  spam (in-flight guard), retrying on the next pump after a failed save
  (attack pass: never-enqueued zombie + transient-failure self-heal).
  Run endpoints therefore report the real disposition
  (`scheduler.describe`: running / waiting-deps|scope|memory / blocked →
  refused 409), never a bare "started" for a card that cannot start; cards
  stranded in `review` by a kill between the review→merged transitions
  are requeued by the sweep like `running` ones; the runner clears a
  crashed worktree's stale `index.lock`/merge state on reuse and treats
  an already-landed branch as merged instead of failing it "empty".
- **Explicit override still exists:** `CENACLE_PARALLEL` (or the
  scheduler's `maxParallel` option) sets a fixed cap when an operator
  deliberately wants one. Unset = dynamic.
- **Resume, don't kill.** A server restart sweeps `running` cards back to
  `queued` (incrementing a `resumes` counter) instead of `blocked`;
  startup then re-enqueues them and the runner reuses the existing
  worktree/branch (dirty files and commits ahead survive). Loop guard:
  after 3 resumes a card is blocked with the interruption count in
  `failReason`, so a card that crashes the server cannot restart-loop
  forever.

## Acceptance checks

- 6 independent cards, no cap configured: all 6 run concurrently.
- A queued runnable card starts on `pump()` with no `enqueue()` call.
- Memory pressure (available < 2 workers' estimate) defers extra starts
  until memory frees and pump runs again; progress never fully stalls.
- `sweepRunning` requeues a running card (`resumes: 1`, failReason
  cleared); the 4th interruption blocks it.
- Explicit `maxParallel`/`CENACLE_PARALLEL` still caps when set.
