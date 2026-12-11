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

## Decisions
- the board is a permanent sidebar, never a toggle — because: the director work must always be visible without a click (2026-12-11)
