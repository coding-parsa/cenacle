# board — cards, workers, merger, red team

## Purpose
The director/worker system: BoardStore (cards on disk), WorkerRunner
(worktree + branch per card, worker session, commit), the red-team review
gate, the parallel CardScheduler, and publishing merged work.

## Policies
- One card = one git worktree + one branch (`task/<id>`), base recorded at
  card creation. Scope is enforced before merge and again at merge time.
- No card runs unless its deps are merged; overlapping scopes never run at
  the same time. There is NO fixed numeric parallelism cap (owner's call,
  docs/specs/parallelism.md): every runnable card auto-starts (deps merged
  + scope free), bounded only by memory admission (available RAM / ~256MiB
  per worker). PIDESK_MINI_PARALLEL is an optional operator override.
  Cards interrupted by a server restart are requeued and resumed in their
  existing worktree (loop guard: blocked after 3 resumes).
- Red team: mechanical verify first, then a read-only reviewer agent.
  Only reproduced blocking findings loop; rounds shrink or escalate
  (src/board/review-loop.js). Acceptance criteria live on the card —
  verification is against them, for any deliverable type, not only code.
- Merger is hybrid: mechanical merge first, agent only on conflict, and a
  `merge-conflict` card back to the director when it cannot resolve.
- Cards may carry token/cost budgets; an over-budget worker is aborted.
- New chat archives the board; a running card blocks new-chat/switch.
- Every agent session (worker/redteam/merger) streams boundary events to a
  per-card JSONL transcript (activity-log.js, capped, crash-tolerant); the
  card carries a live `activity` summary {turns, tools, sessions, lastAt}
  counting worker turns only (pi turn_end events, cumulative across
  requeues). Board reset archives the transcripts with the board.
  Cards also carry `models`: the exact provider/model strings that ran,
  in order (consecutive repeats collapsed, capped at 20), captured from
  pi's per-message model naming — under router/auto the session model is
  virtual, so this is the only place the physical model is observable,
  including mid-run failovers. Cumulative across requeues/sessions.
  Transcripts are observability only — no scheduling/merge/budget decision
  reads them; a cold runner resumes counters from them (display), never
  below the transcript. A symlinked log dir/file is refused outright.
  One server process per data dir is assumed (merge-on-save tolerates
  readers, not concurrent writers/resets).

## Decisions
- Merger authority stops at mechanical conflicts — semantic ones escalate —
  because a merger inventing behavior is worse than a blocked card.
