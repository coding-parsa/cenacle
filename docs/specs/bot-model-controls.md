# Spec: bot model + thinking controls

> Bot chats must not be second-class: the bot view gets the same
> model/thinking pickers as the main chat, and the choice is per-bot
> and persistent. (Owner: "why should their UI differ at all?")

## Behavior

- Bot view composer gains the model combobox + thinking select, mirroring
  the main chat controls (same catalog, same search/arrow/Enter semantics).
- Selection is stored on the bot record (`modelProvider`/`modelId`/
  `thinkingLevel` in bots.json) and survives restarts.
- With no stored model the bot runs the tier router (`router/auto`,
  standard tier) exactly as before. A stored explicit model wins: the
  engine is created with `--model <provider>/<id>` and no router extension.
- Changing the picker on a live engine applies immediately (pi set_model /
  set_thinking_level) and persists; on a cold bot it persists and applies
  at engine creation.
- The general bot is never routed through these endpoints (400, main chat).

## API

| Method | Path | Answer |
|---|---|---|
| GET | `/api/bots/:id/options` | `{models, levels, selection}` (catalog from the main engine) |
| POST | `/api/bots/:id/model` | `{provider, modelId}` → `{ok, selection}` |
| POST | `/api/bots/:id/thinking` | `{level}` → `{ok, selection}` |

Unknown bot → 404; `__general` → 400; missing fields → 400.

## Acceptance checks

- [ ] Bot view shows model + thinking controls; selecting applies + persists across restart.
- [ ] No selection stored → bot behaves exactly as before (tier router).
- [ ] Main chat pickers unchanged.
- [ ] `npm test` green.
