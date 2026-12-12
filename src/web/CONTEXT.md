# web — the UI

## Purpose
Chat (left), board + sessions + bots (right sidebar, always visible),
settings panel. Plain ES modules, no build step.

## Policies
- The UI is a projection: the server owns state and pushes snapshots over
  SSE; the browser never decides what a message means.
- render.js is pure and tested; app.js only paints (textContent except
  mdHtml output, which is escaped-first sanitized HTML).
- Sending while busy asks steer-vs-follow-up in a dialog; queued messages
  show in the queue panel and enter the transcript only on delivery.
- Worker visibility: each card row shows its turn/tool counts without
  opening anything; "view work" opens the recorded agent sessions
  (GET /api/board/cards/:id/activity) in a dialog that live-refreshes
  while open and closes itself if the board resets under it.
- Bots render as compact cards (avatar initial, one-line path, identity
  clamped to two lines; full text stays in tooltips/headers). The general
  bot heads the list with a "main chat" chip.
- Sessions lists (main and per-bot) are paged server-side: newest 25 by
  default with a "show all (N)" expander, in a height-capped scrollbox;
  unchanged lists are not re-rendered on the 3s poll (2026-12-12).
- Board: only active cards (queued/running/review) are always visible;
  finished cards collapse into a "history" toggle (counts of failed/
  blocked stay in its label). Each card also shows, small, the exact
  models that ran in order, comma-separated.
- Responsive (docs/specs/responsive-ui.md): ≥901px the board stays the
  permanent sidebar. ≤900px it becomes a right-hand drawer (toggle in
  the header, badge = active-card count, red/"!" when failed/blocked
  history waits, close via toggle/close/scrim/Escape; choosing a bot or
  session closes it; resizing up clears it). Shell is 100dvh with
  safe-area padding; ≤640px controls stack and bot tabs scroll
  horizontally; ≤900px fields are ≥16px (no iOS focus zoom); coarse
  pointers get ≥40px targets.

## Decisions
- the board is a permanent sidebar, never a toggle — because: the director work must always be visible without a click (2026-12-11)
- ≤900px the board is a drawer instead — because: a permanent sidebar cannot coexist with a usable chat on a phone; the header badge (active count, alert state) keeps the "always visible" information without the space (2026-12-12)
