# bots — the bot registry

## Purpose
BotStore: named bots bound to one folder each, persisted to bots.json.
A bot is a director session for its repo (see src/app/bot-service.js for
the lifecycle: allowed roots, git init, identity).

## Decisions
- Identity is assigned at creation (explicit, or a director-of-this-repo
  default) — a bot is a role, not just a folder.
- Names and paths are unique; the same folder cannot be two bots.
