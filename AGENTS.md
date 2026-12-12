# cenacle

> You, a pi director, its bots and its workers around one table: chat, board
> and workers in one web UI over a clean core (one `pi --mode rpc` child).

## Rules

- **Zero runtime dependencies, no build step.** Node builtins only; the frontend
  is plain ES modules served from `src/web/`.
- **Dependency direction is the architecture.** `src/web` talks HTTP only.
  `src/adapters` may import `src/app`; `src/app` may import `src/core`; `src/core`
  imports nothing from adapters and nothing from `node:*` except pure helpers.
- **pi stops at the adapter.** `src/adapters/pi-engine.js` translates pi's RPC
  records into domain events; nothing above it knows pi's shapes.
- **Fail loud.** A model error, an extension dialog, a crashed child: the UI
  shows it. Silence is a bug, not a default.
- **One aggregate.** `ChatSession` in `src/core/chat.js` owns conversation state;
  everything else projects it.
- **Test first.** Every behavior gets a `node:test` suite under `test/`;
  `npm test` must stay green. The engine is tested against
  `test/fixtures/fake-pi.js`, never a real model.
- **Hunt edge cases, always.** Before calling any slice done, deliberately
  attack it: crashes mid-flight, restarts, missing processes, malformed
  input, wrong-order calls, duplicates, empty/oversized data, dead networks.
  Actively *want* to break it; a found bug is a failed-then-fixed test in the
  same change, never a shrug. Happy-path-only testing is unfinished work.
- **No secrets in the repo.** pi credentials live in `~/.pi/agent`; nginx auth in
  `/etc/nginx/cenacle.htpasswd`.
- `docs/specs/minimal-v1.md` is the v1 contract: change it in the same commit as
  the code.

## Map

- `src/core/` — domain (chat aggregate, events, ports)
- `src/app/` — use cases
- `src/adapters/` — pi RPC, HTTP + SSE
- `src/web/` — the UI
- `test/` — suites + the fake pi
- `docs/specs/` — the v1 spec
