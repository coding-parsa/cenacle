# merge — the merge train

## Purpose
Phase A of merging: mechanical, transactional. `attemptMerge` refuses
out-of-scope diffs and dirty main worktrees up front, merges in a detached
throwaway worktree, runs the tests there, and only then advances the base.

## Policies
- Nothing advances the base on conflict, red tests, empty branches, or
  out-of-scope diffs. Failures return structured results, never throw.
- The main worktree is synced only when it was clean at attempt start.

## Decisions
- Detached-worktree merge instead of merging in place — because a failed
  attempt must leave zero trace on the base ref.
