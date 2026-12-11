# app — use cases

## Purpose
ChatService (chat transcript fan-out, retry policy, compaction tripwire,
crash recovery), BotService (folder-bound bot
sessions), BoardWatcher, tier routing config.

## Policies
- Resilience ladder: engine crash → restart + requeue; server restart →
  persisted queue restored; provider error → bounded prompt retry;
  model/provider death → router failover. Nothing silently stops.
- Auto-compact is our policy at settle-time (threshold in tokens), not a
  mid-run interruption.
- Bot paths are confined to allowlisted roots (symlinks resolved);
  adding a bot git-inits its folder and keeps secrets out of the first
  commit.

## Decisions
- Chat is the director: one conversation with the user, delegation via
  board tools. Specialist bots are directors of their own repos; the main
  bot is director of directors.
