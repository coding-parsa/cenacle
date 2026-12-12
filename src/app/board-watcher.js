// BoardWatcher: remembers which terminal card states it has already
// reported, so the director is woken exactly once per card completion —
// including a card that was requeued and merged again later (a
// non-terminal sighting clears the memory). Reports per card are capped
// so a retry loop can never wake the director forever.

const TERMINAL = new Set(["merged", "failed", "blocked"]);

// The key is status+reason only: bookkeeping writes (wakeReports) bump
// updatedAt without changing the outcome, and must not re-trigger a wake.
// A genuine re-failure after requeue is separated by the non-terminal
// sighting clearing the memory in scan().
const keyOf = (card) => `${card.status}@${card.failReason || ""}`;

/** One flattened line per card: titles/reasons can never smuggle extra lines into the wake prompt. */
export function wakeMessage(cards) {
  const oneLine = (v) => String(v ?? "").replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim();
  const lines = cards.map(
    (c) => `${c.id} "${oneLine(c.title)}" is now ${c.status}${c.failReason ? `: ${oneLine(c.failReason)}` : ""}`,
  );
  return `[board update]\n${lines.join("\n")}\nDecide the next step: continue the plan, create a follow-up card, or requeue. Report to the user ONLY if a decision or blocker needs them, or work they asked for has finished — briefly, per your reporting contract; otherwise act silently and end your turn without a message. Do not retry a failed card more than once without new information.`;
}

export class BoardWatcher {
  constructor({ board, maxReportsPerCard = 3 }) {
    this.board = board;
    this.maxReportsPerCard = maxReportsPerCard;
    this.seen = new Map(); // card id -> "status@updatedAt" last reported
    this.counts = new Map(); // card id -> reports issued
  }

  markInitial() {
    for (const card of this.board.listCards()) {
      if (card.wakeReports) this.counts.set(card.id, card.wakeReports);
      if (!TERMINAL.has(card.status)) continue;
      // A card swept to blocked by a server restart is news the director
      // has not heard yet — leave it unreported so the first scan wakes.
      if (card.status === "blocked" && /server restarted/.test(card.failReason || "")) continue;
      this.seen.set(card.id, keyOf(card));
    }
  }

  scan() {
    const fresh = [];
    for (const card of this.board.listCards()) {
      if (!TERMINAL.has(card.status)) {
        this.seen.delete(card.id); // alive again: next terminal state is news
        continue;
      }
      const key = keyOf(card);
      if (this.seen.get(card.id) === key) continue;
      this.seen.set(card.id, key);
      const count = this.counts.get(card.id) || 0;
      if (count >= this.maxReportsPerCard) continue;
      this.counts.set(card.id, count + 1);
      fresh.push(card);
    }
    return fresh;
  }
}
