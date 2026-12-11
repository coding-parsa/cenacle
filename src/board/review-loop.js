// Review-loop policy: pure, mechanical, and deliberately boring. The red
// team may loop only while blocking findings are shrinking, rounds remain,
// and time remains. Anything else escalates to the director instead of
// burning rounds forever. Advisory or unreproduced findings never loop.

/**
 * @param {object} input
 * @param {number} input.round current review round (0-based)
 * @param {number} [input.maxRounds]
 * @param {Array<{key: string, severity?: string, reproduced?: boolean}>} input.findings
 * @param {string[]} [input.previousBlockingKeys]
 * @param {number} [input.elapsedMs]
 * @param {number} [input.budgetMs]
 * @returns {{action: "pass"|"continue"|"escalate", reason: string, nextRound?: number, blockingKeys: string[]}}
 */
export function decideReviewLoop({
  round = 0,
  maxRounds = 3,
  findings = [],
  previousBlockingKeys = [],
  elapsedMs = 0,
  budgetMs = 30 * 60_000,
} = {}) {
  const blockingKeys = (findings || [])
    .filter((f) => f && f.severity === "blocking" && f.reproduced)
    .map((f) => String(f.key));

  if (!blockingKeys.length) {
    return { action: "pass", reason: "no blocking findings", blockingKeys };
  }
  if (elapsedMs > budgetMs) {
    return { action: "escalate", reason: `review time budget exceeded (${elapsedMs}ms > ${budgetMs}ms)`, blockingKeys };
  }
  if (round >= maxRounds) {
    return { action: "escalate", reason: `review round cap reached (${round}/${maxRounds})`, blockingKeys };
  }
  if (round > 0 && previousBlockingKeys.length > 0 && blockingKeys.length >= previousBlockingKeys.length) {
    return {
      action: "escalate",
      reason: `no progress: ${blockingKeys.length} blocking finding(s), was ${previousBlockingKeys.length}`,
      blockingKeys,
    };
  }
  return {
    action: "continue",
    reason: `${blockingKeys.length} blocking finding(s) to fix`,
    nextRound: round + 1,
    blockingKeys,
  };
}
