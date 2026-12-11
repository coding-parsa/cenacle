// BoardWatcher: remembers which terminal card states it has already
// reported, so the director is woken exactly once per card completion —
// including a card that was requeued and merged again later.

const TERMINAL = new Set(["merged", "failed", "blocked"]);

export class BoardWatcher {
  constructor({ board }) {
    this.board = board;
    this.seen = new Map(); // card id -> updatedAt last reported
  }

  markInitial() {
    for (const card of this.board.listCards()) {
      if (TERMINAL.has(card.status)) this.seen.set(card.id, card.updatedAt);
    }
  }

  scan() {
    const fresh = [];
    for (const card of this.board.listCards()) {
      if (!TERMINAL.has(card.status)) continue;
      if (this.seen.get(card.id) === card.updatedAt) continue;
      this.seen.set(card.id, card.updatedAt);
      fresh.push(card);
    }
    return fresh;
  }
}
