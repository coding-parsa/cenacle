# Audit log + calm chat: everything recorded, little shown

Owner call (2026-12-12): every action of every bot/director/worker must be
persisted so it can be debugged and re-inspected later (by the user on
demand and by agents themselves) — but the chat must stay calm. The user
has limited patience for AI text: routine traffic between directors,
board and cards must not sit in front of their eyes, while anything that
needs their decision, or a finished milestone, must reach them in a short,
dedicated message.

Evidence (prod general session, read before this spec): `[board update]`
synthetic prompts render as user bubbles; each director tool call is a
visible row plus narration text between calls; report deliverables were
pasted verbatim (27-item table). Durable history existed only scattered
(pi session files, worker-logs, transient journal) — no unified audit.

## Audit log (record everything)

- `AuditLog` in `src/board/audit-log.js` (beside ActivityLog): append-only JSONL at
  `<data>/audit/audit.jsonl`, one event per line:
  `{id, ts, actor, type, ...fields}`. Serialized appends (call order =
  file order), rotation at `maxBytes` (default 10 MiB) keeping `maxFiles`
  (default 5) generations. A line larger than `maxBytes` is written alone
  into a fresh file (rotation can never loop).
- Sanitization is the writer's job: strings truncated over `maxString`
  (default 1000 chars, marker appended), secret-looking keys
  (`password|secret|token|apiKey|authorization|credential`, case-insensitive)
  redacted, circular structures dropped safely. `record()` NEVER throws
  into callers: failures are swallowed and counted (`dropped` counter);
  logging must never break a run.
- Emitters (all best-effort, via an injected `onEvent` callback):
  - BoardStore: `card_created`, `card_status` (from→to + reason),
    `board_swept` (resume requeues / loop-guard blocks).
  - CardScheduler: `card_started`, `card_deferred` (memory/scope/deps —
    once per defer episode, never per pump), `card_settled`
    (status + reason, incl. unknown-card/vanished-dep settles).
  - WorkerRunner: `worker_run_started` (branch/worktree/resumed),
    `worker_finished` (turns/tools/models), `redteam_round`
    (round, findings, blocking), `merge_result`, `publish_result`,
    `card_escalated`.
  - ChatService: `chat_prompt` (source `user|board-watcher|restore`,
    chars + short preview), `chat_error`, `chat_compacted`,
    `chat_session_switched`/`chat_session_new`.
  - BotService: `bot_created`, `bot_message_sent`, `bot_model_changed`,
    `bot_thinking_changed`, `bot_compacted`, `bot_session_switched`.
  - main: `server_started`, `board_wake_issued` (card ids).
- Read side: `AuditLog.read({limit, actor, type, cardId, botId, q, since})`
  scans newest-first within a byte budget (`maxScanBytes`), tolerates a
  torn final line, returns `{events (newest first), scannedTruncated}`.
- HTTP: `GET /api/audit?limit=1..200&actor=&type=&cardId=&botId=&q=&since=`
  (invalid limit/since → 400; absent audit log → empty list, not 500).
- Director tools `audit_recent` / `audit_search` (read-only, bounded)
  over the same endpoint, so an agent can re-inspect past actions after a
  restart or compact without the user pasting anything.

## Calm chat (show little by default)

- A `details` header toggle, OFF by default (persisted in
  `localStorage` key `cenacle:chatDetails`). Clean mode hides:
  - board-wake messages (synthetic `[board update]` user messages,
    detected in `render.js` so shipped history is covered too);
  - internal tool rows (`board_*`, `bot_*`, `docs_*`, `self_*`,
    `audit_*`) — except failed ones, which stay visible (fail loud).
  The toggle reveals both; in details mode wakes render as one muted
  line, not a user bubble. Notices, errors, user text, assistant text
  and thinking (already collapsed) are unaffected.
- Sidebar "Audit log" section: a closed `<details>` (never auto-open).
  "show" fetches the newest 50 events as compact lines
  (`HH:MM:SS actor type summary`); a second click refreshes.
- Reporting contract (main + bot system prompts, and the wake prompt):
  chat text to the user is only for (a) a decision/question, (b) a
  blocker needing the user, (c) a finished milestone or risk. Short —
  normally ≤3 lines; never narrate tool traffic; never paste card
  reports verbatim (summarize ≤5 bullets, name the card). Routine board
  updates are handled silently; a blocked-only card the user never asked
  about does not get a chat message. `wakeMessage` no longer says
  "or report to the user" unconditionally.

## Acceptance checks

- [ ] Audit round-trip: events persist across instances; concurrent
      records keep call order; rotation bounds total files and keeps the
      newest events readable; torn last line ignored; oversized/secret/
      circular payloads sanitized without throwing; unwritable dir →
      record swallows, read reports empty/error, app unaffected.
- [ ] Emitters: create→start→status→settle sequence for a card is in the
      log; scheduler defer recorded once per episode; runner worker/
      redteam/merge events carry card id, counts and outcomes.
- [ ] HTTP `/api/audit` filters work; bad params → 400; no log file yet
      → 200 empty.
- [ ] Director can call `audit_recent`/`audit_search` and get bounded,
      newest-first lines.
- [ ] `messageView` marks board wakes; `blockView` marks internal tools;
      clean-mode CSS hides both (errors exempt); toggle persists and
      defaults off.
- [ ] Prompts contain the reporting contract (main, bot, wake).
- [ ] Full suite green; deployed; prod `/api/audit` shows recent events
      after a restart (incl. `server_started`).
