# Spec: minimal-v1

> The smallest version: one `pi` RPC child, one web UI, deployed at
> `c.codingparsa.com`. Clean architecture first; features later.

## Goal

A single-page harness: type a message, watch one `pi` agent stream its answer
and tool calls, stop it when needed. Nothing else.

## Non-goals (v1)

- multiple bots / sessions in the UI
- director, board, tasks, workers
- Telegram, away mode, memory, notebook, screens
- model/skill/tool editing in the UI
- accounts beyond one nginx basic-auth user

## Shape

Hexagonal-lite, zero runtime dependencies, no build step, Node >= 22.

```
src/core/      domain only: ChatSession aggregate, domain events, port shapes
src/app/       use cases: ChatService (prompt, abort, snapshot)
src/adapters/  pi RPC engine, node:http + SSE server, static files
src/web/       plain ES modules: index.html, app.js, render.js, style.css
test/          node:test suites; adapters tested against fakes
deploy/        systemd unit, nginx vhost, deploy script
```

Dependency direction: `web -> (http only)`, `adapters -> app -> core`,
`core -> nothing`. `core` never imports `node:child_process`, `node:http` or pi.

## Contracts

### AgentEngine port (`src/core/ports.js`)

```
start(): Promise<State>
prompt(text): Promise<{disposition:"started"|"queued"|"handled"}>
abort(): Promise<void>
history(): Promise<object[]>   // recorded domain events, replayed into the UI
onEvent(listener): unsubscribe
stop(): Promise<void>
```

### Domain events (core vocabulary, adapter-agnostic)

`turn_started`, `text_delta`, `text_end`, `thinking_delta`, `thinking_end`,
`tool_start`, `tool_update`, `tool_end`, `turn_ended`, `settled`,
`queue_update`, `notice`, `engine_status`, `engine_error`.

### HTTP API

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/api/health` | – | `{ok:true,status}` |
| GET | `/api/state` | – | snapshot `{status,messages}` |
| GET | `/api/events` | – | SSE: `snapshot` once, then domain events |
| POST | `/api/prompt` | `{message}` | `{ok:true,disposition}` |
| POST | `/api/steer` | `{message}` | `{ok:true,disposition}` |
| POST | `/api/clear-queue` | – | `{ok:true,cleared:{steering,followUp}}` |
| POST | `/api/new-session` | – | `{ok:true,cancelled}` |
| POST | `/api/compaction-threshold` | `{thresholdTokens}` | `{ok:true,compactionThresholdTokens}` |

Resilience: pi crashes restart with backoff and the lost queue is re-sent;
the undelivered queue is persisted to `queue.json` and restored after a
server restart; a provider error on a delivered prompt re-sends it (bounded,
`PIDESK_MINI_` retry delay), and the pi virtual-model router
(`src/extensions/auto-router.js`, `router/auto`, chain in `PI_ROUTER_CHAIN`)
advances to the next physical model when a turn fails.

Auto-compaction policy: at `settled`, if context tokens pass the configured
threshold, the service asks pi to compact once and notices the result.
Default 240,000 tokens; set via `PIDESK_MINI_COMPACT_THRESHOLD_TOKENS` or the UI (empty in the UI turns it off until restart).
| POST | `/api/abort` | – | `{ok:true}` |
| GET | `/api/options` | – | `{models, levels, selection}` |
| POST | `/api/model` | `{provider, modelId}` | `{ok:true, selection}` |
| POST | `/api/thinking` | `{level}` | `{ok:true, selection}` |

Unknown path: 404. Wrong method: 405. Bad/oversized JSON body: 400.

### pi RPC adapter

- spawn `PI_BIN` (default `pi`) with `--mode rpc --name <name> --session-dir <dir>`
  plus optional `--session`, `--model`, `--thinking` from env.
- strict JSONL: split only on LF; strip CR; tolerate U+2028/U+2029 inside strings.
- correlate `{id}` commands with `{type:"response",id}` answers, with a timeout.
- one prompt frame at a time; while streaming send `streamingBehavior:"followUp"`.
- auto-answer extension UI dialogs (confirm yes, select first, input empty,
  editor prefill) and surface each as a `notice`.
- restart the child with backoff on unexpected exit; `stop()` disables restart.

## Failure behavior

- pi missing / exits: UI shows `engine_error`, status `error`; server stays up.
- prompt rejected: the API answers 409 with pi's error, the user message stays.
- abort while idle: no-op, `{ok:true}`.
- SSE client disconnects: no server error, no memory growth (listener removed).
- server restart: pi session dir stays; the newest session is resumed.

## Security

- App binds `127.0.0.1`; nginx terminates TLS and enforces basic auth.
- No secrets in the repo or logs; pi credentials stay in `/root/.pi/agent`.
- Static file serving resolves paths under `src/web` only (no traversal).

## Acceptance checks

- [ ] `npm test` is green (core, service, engine with a fake pi, HTTP, render).
- [ ] `node src/main.js` serves the UI on `127.0.0.1:5190`; a prompt streams text
      and a tool row from a real pi child.
- [ ] stop aborts a running turn and the UI settles back to idle.
- [ ] `c.codingparsa.com` answers over HTTPS with basic auth; without the
      password it is 401.
- [ ] `systemctl restart pidesk-mini` resumes the newest pi session.

## Deployment

- `/opt/pidesk-mini` (code), `/var/lib/pidesk-mini` (data/sessions),
  `/etc/pidesk-mini.env` (config), `pidesk-mini.service`,
  nginx vhost `c.codingparsa.com` -> `127.0.0.1:5190`, certbot cert.
- Never touch the existing `pi-desk.service` or `/opt/pi-desk`.
