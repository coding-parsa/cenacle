# bots — the bot registry

## Purpose
BotStore: named bots bound to one folder each, persisted to bots.json.
A bot is a director session for its repo (see src/app/bot-service.js for
the lifecycle: allowed roots, git init, identity).

## Decisions
- Identity is assigned at creation (explicit, or a director-of-this-repo
  default) — a bot is a role, not just a folder.
- Names and paths are unique; the same folder cannot be two bots.
- Bot transcripts reload pi's persisted session history on first read
  after a restart (serialized with sends, loaded once, replaces live
  state); per-bot session files can be listed and switched to from the
  UI, and a busy bot refuses the switch (2026-12-12). History loads are
  deduped and time-bounded so a hung pi cannot stall the bot's queue.
- In the UI a specialist bot takes over the main column (its chat and
  composer replace the director's) and the sidebar Sessions list shows
  its sessions; switching is peer-to-peer tabs (general is a tab, not a
  home), the last opened bot is restored on reload, and transcript
  reads bypass the send queue once loaded so replies stream in live
  (optimistic send bubble + 1s poll). The bot view header carries a
  "new" button (POST /api/bots/:id/sessions/compact) that compacts
  the conversation in place — pi summarizes it and the same session
  continues with a few thousand tokens of context — instead of a
  fresh start from zero. The label stays "new" everywhere (the main
  header's "new" button does the same via POST /api/compact); only
  the behavior is compact (owner's call, 2026-12-12). Bot chats also
  carry the main chat's model/thinking pickers: the choice persists
  per bot on its record and an explicit model beats tier routing
  (docs/specs/bot-model-controls.md).
- Monorepo section bots: a bot may live in a subfolder of a bigger repo;
  it records the repo `root` separately from its folder `path`, chats
  from its folder but executes cards at the root with repo-relative
  scopes, and the HTTP layer confines its cards to its section folder
  (cross-section work belongs to the parent bot). Escalation cards keep
  the originating bot. Directory depth is flat in the UI — hierarchy is
  by delegation (bot_send), not by nesting in the registry (2026-12-12).
- The general bot (director of directors) heads every listing but is NOT
  stored: it is the main chat session. `__general` cannot be messaged,
  given cards, or re-added at its path/name — those fail with a pointer
  back to the main chat (2026-12-12).
