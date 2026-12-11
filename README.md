# PiDesk Mini

The smallest PiDesk: **one `pi --mode rpc` child, one web UI**. Zero runtime
dependencies, no build step, Node >= 22.

This is the clean-core v1: chat with one pi agent, watch its text, thinking and
tool calls stream, stop it when needed. Everything else (board, director,
Telegram, memory) is deliberately out.

## Run

```bash
npm start          # node src/main.js
# open http://127.0.0.1:5190
```

## Configuration (environment)

| variable | default | meaning |
|---|---|---|
| `PIDESK_MINI_HOST` | `127.0.0.1` | bind address |
| `PIDESK_MINI_PORT` | `5190` | port |
| `PIDESK_MINI_DATA` | `~/.local/share/pidesk-mini` | sessions (pi session dir) |
| `PIDESK_MINI_CWD` | harness install dir | the main (director) bot's folder; its tools can reach any path the process can |
| `PI_BIN` | `pi` | the pi executable |
| `PI_MODEL` | pi's default | `provider/model` passed to pi |
| `PI_THINKING` | pi's default | thinking level |
| `PIDESK_MINI_PI_ARGS` | – | extra argv for pi, space separated |

## Architecture

```
src/core/      domain: ChatSession aggregate, domain events, port shapes
src/app/       use cases: ChatService (prompt, abort, snapshot, subscribe)
src/adapters/  pi-engine (RPC), http-server (REST + SSE), static files
src/web/       index.html + plain ES modules (render.js is pure and tested)
test/          node:test suites; adapters are tested against a fake pi
deploy notes   docs/specs/minimal-v1.md
```

Dependency direction: `web -> HTTP only`, `adapters -> app -> core`, `core ->
nothing`. pi's record shapes stop at `src/adapters/pi-engine.js`; above it only
domain events exist.

## Tests

```bash
npm test           # node --test test/
```

The pi engine is tested against `test/fixtures/fake-pi.js`, a scripted RPC child,
so no model is called in the suite.

## Deploy

Lives on `hermes-vps` (103.75.199.238) at <https://c.codingparsa.com>, behind
nginx basic auth, next to (not touching) the original `pi-desk.service`.

- code `/opt/pidesk-mini`, data `/var/lib/pidesk-mini`, config `/etc/pidesk-mini.env`
- `pidesk-mini.service`, port `5190` on `127.0.0.1`
- nginx vhost `c.codingparsa.com`, auth `/etc/nginx/pidesk-mini.htpasswd`, certbot cert

```bash
tar czf - --exclude=node_modules --exclude=.git . | ssh hermes-vps 'tar xzf - -C /opt/pidesk-mini'
ssh hermes-vps 'systemctl restart pidesk-mini'
```
