# Cenacle

You, a pi director, its bots and its workers around one table: **one
`pi --mode rpc` child, one web UI**. Zero runtime dependencies, no build
step, Node >= 22.

Chat with the director, watch its text, thinking and tool calls stream, stop
it when needed — and let it delegate: board cards for workers, specialist
bots for their own repos. (Cenacle was named *pidesk-mini* until 2026-12;
old deployments still work, see Configuration.)

## Run

```bash
npm start          # node src/main.js
# open http://127.0.0.1:5190
```

## Configuration (environment)

Renamed from *pidesk-mini* in 2026-12: a legacy `PIDESK_MINI_*` variable is
still honored wherever the `CENACLE_*` name is absent (the new name wins
when both are set), so an existing systemd EnvironmentFile keeps working.

| variable | default | meaning |
|---|---|---|
| `CENACLE_HOST` | `127.0.0.1` | bind address |
| `CENACLE_PORT` | `5190` | port |
| `CENACLE_DATA` | `~/.local/share/cenacle` | sessions (pi session dir) |
| `CENACLE_CWD` | harness install dir | the main (director) bot's folder; its tools can reach any path the process can |
| `PI_BIN` | `pi` | the pi executable |
| `PI_MODEL` | pi's default | `provider/model` passed to pi |
| `PI_THINKING` | pi's default | thinking level |
| `CENACLE_PI_ARGS` | – | extra argv for pi, space separated |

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

- code `/opt/cenacle`, data `/var/lib/cenacle`, config `/etc/cenacle.env`
- `cenacle.service`, port `5190` on `127.0.0.1`
- nginx vhost `c.codingparsa.com`, auth `/etc/nginx/cenacle.htpasswd`, certbot cert

```bash
tar czf - --exclude=node_modules --exclude=.git . | ssh hermes-vps 'tar xzf - -C /opt/cenacle'
ssh hermes-vps 'systemctl restart cenacle'
```
