# extensions — pi process plugins

## Purpose
Built-in pi extensions loaded into our engine sessions. They are the only
place where product behavior enters the pi process; servers and the board
stay outside it.

## Decisions
- `auto-router.js` registers the `router/auto` virtual model. Routing is
  free-first: fast tier starts at muse-ember-free, standard at subq-savant,
  strong at nemotron (see src/app/tier-models.js for the chain config).
  - because: the harness must never stop on one provider; a 429/quota error
    ends a run WITHOUT a routed retry, so the router also advances when a
    fresh user request arrives after a failed assistant turn.
- `director.js` tools talk to the board over the same HTTP API as the UI
  (no second board logic inside pi).
- `docs.js` implements the CONTEXT.md documentation system: confined to the
  session cwd, read/write/append-decision only.

## Dead ends
- Per-request model classification by the router: rejected. The director
  classifies once per card (tier) with full task context; the router is the
  execution safety net, not a second classifier.
