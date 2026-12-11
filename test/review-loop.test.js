import test from "node:test";
import assert from "node:assert/strict";
import { decideReviewLoop } from "../src/board/review-loop.js";

const blocking = (keys) => keys.map((key) => ({ key, severity: "blocking", reproduced: true }));

test("no blocking findings passes, advisory never loops", () => {
  const decision = decideReviewLoop({
    round: 0,
    findings: [{ key: "style", severity: "advisory", reproduced: false }],
  });
  assert.equal(decision.action, "pass");
});

test("an unreproduced blocking claim does not loop either", () => {
  const decision = decideReviewLoop({
    round: 0,
    findings: [{ key: "maybe-bug", severity: "blocking", reproduced: false }],
  });
  assert.equal(decision.action, "pass");
});

test("first round with blocking findings continues to a fix round", () => {
  const decision = decideReviewLoop({ round: 0, findings: blocking(["a", "b"]) });
  assert.equal(decision.action, "continue");
  assert.equal(decision.nextRound, 1);
  assert.deepEqual(decision.blockingKeys, ["a", "b"]);
});

test("findings not shrinking means no progress: escalate, do not loop", () => {
  const decision = decideReviewLoop({
    round: 1,
    previousBlockingKeys: ["a", "b"],
    findings: blocking(["a", "c"]), // b fixed, c appeared: net zero progress
  });
  assert.equal(decision.action, "escalate");
  assert.match(decision.reason, /no progress/);
});

test("the same finding twice in a row escalates", () => {
  const decision = decideReviewLoop({
    round: 1,
    previousBlockingKeys: ["a"],
    findings: blocking(["a"]),
  });
  assert.equal(decision.action, "escalate");
});

test("shrinking findings may continue until the round cap", () => {
  const one = decideReviewLoop({ round: 1, previousBlockingKeys: ["a", "b"], findings: blocking(["a"]) });
  assert.equal(one.action, "continue");
  const capped = decideReviewLoop({
    round: 3,
    maxRounds: 3,
    previousBlockingKeys: ["a", "b"],
    findings: blocking(["a"]),
  });
  assert.equal(capped.action, "escalate");
  assert.match(capped.reason, /round/);
});

test("goalposts moving every round still escalate by the cap", () => {
  // each round finds fewer but brand-new issues: progress on count,
  // but the cap is absolute so the loop always terminates
  const d = decideReviewLoop({
    round: 3,
    maxRounds: 3,
    previousBlockingKeys: ["a", "b", "c", "d"],
    findings: blocking(["z"]),
  });
  assert.equal(d.action, "escalate");
});

test("time budget exceeded escalates even with progress", () => {
  const decision = decideReviewLoop({
    round: 1,
    previousBlockingKeys: ["a", "b"],
    findings: blocking(["a"]),
    elapsedMs: 31 * 60_000,
    budgetMs: 30 * 60_000,
  });
  assert.equal(decision.action, "escalate");
  assert.match(decision.reason, /budget/);
});

test("a later pass clears earlier blocking findings", () => {
  const decision = decideReviewLoop({
    round: 2,
    previousBlockingKeys: ["a"],
    findings: [],
  });
  assert.equal(decision.action, "pass");
});
