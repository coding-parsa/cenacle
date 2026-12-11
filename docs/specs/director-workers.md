# Director / workers / merger — design notes (agreed, pre-build)

Roles:

- **Director** plans: creates cards (title, goal, scope, deps, tier), assigns,
  reviews results. Never does execution or merges.
- **Worker** executes one card in its own `git worktree` on branch
  `task/<id>-<slug>`, commits there, runs tests, reports briefly.
- **Merger** is hybrid and serial (merge train):
  - Phase A (mechanical, code): merge in a throwaway worktree; scope check
    before merging; run the project tests on the merged head. Clean + green
    advances the base. (`src/merge/merge-train.js` — done and tested.)
  - Phase B (agent, spawned only on conflict/test failure): sees both diffs
    and the conflicted files; may fix mechanical conflicts only; must re-run
    tests; must not change behavior beyond the resolution.
  - Phase C (escalation): if B cannot resolve, a `merge-conflict` card goes
    back to the director with the conflict report as artifact.

Decisions:

- Scope is enforced before a branch is created and again at merge time
  (diff outside scope ⇒ refuse).
- Acceptance to merge: tests green on the merged head + diff inside scope +
  worker's reported tests. A merge that fails any gate merges nothing.
- Base is `main` at card creation (sha recorded on the card); the serial
  train keeps drift small. Rebase strategy revisited only if drift hurts.
- Tier is the only director-set routing dimension at first (`fast`,
  `standard`, `strong`); `risk` is derived from scope paths later, not a
  card field. The pi virtual-model router (`router/auto`) is the execution
  safety net under the tier, not a second classifier.
