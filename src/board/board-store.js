// BoardStore: the director's cards, persisted as one JSON file written
// atomically (tmp + rename). Statuses move on a fixed transition table;
// anything else throws. Pi owns delivered history; this file owns intent.

import fs from "node:fs";
import path from "node:path";

export class BoardError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "BoardError";
  }
}

export const TIERS = ["fast", "standard", "strong"];

const TRANSITIONS = {
  queued: ["running", "blocked"],
  running: ["review", "failed", "blocked"],
  review: ["merged", "blocked"],
  blocked: ["queued", "failed"],
  failed: ["queued"],
  merged: [],
};

export function validateVerifyCommand(value) {
  if (!Array.isArray(value) || !value.length || value.some((v) => typeof v !== "string" || !v)) {
    throw new BoardError("verifyCommand must be a non-empty list of strings");
  }
  return [...value];
}

export const scopesOverlap = (a, b) => {
  const norm = (p) => String(p).replace(/\/+$/, "");
  return a.some((x) =>
    b.some((y) => {
      const nx = norm(x);
      const ny = norm(y);
      return nx === ny || nx.startsWith(`${ny}/`) || ny.startsWith(`${nx}/`);
    }),
  );
};

export class BoardStore {
  constructor({ file, now = Date.now, onEvent = null }) {
    this.file = file;
    this.now = now;
    this.cards = [];
    this.loaded = false;
    this.onEvent = onEvent; // audit tap: observability only, never affects behavior
  }

  #audit(event) {
    try {
      this.onEvent?.(event);
    } catch {
      // a broken audit tap must never break the board
    }
  }

  async load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") {
        this.cards = [];
        this.loaded = true;
        return this;
      }
      throw new BoardError(`board file unreadable: ${this.file} (${err.message})`, { cause: err });
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new BoardError(`board file is corrupt (parse failed): ${this.file}`, { cause: err });
    }
    if (!data || !Array.isArray(data.cards)) {
      throw new BoardError(`board file is corrupt (no cards array): ${this.file}`);
    }
    this.cards = data.cards;
    this.assertAcyclic();
    this.loaded = true;
    return this;
  }

  assertAcyclic() {
    const byId = new Map(this.cards.map((c) => [c.id, c]));
    const state = new Map(); // id -> "visiting" | "done"
    const visit = (id, trail) => {
      const mark = state.get(id);
      if (mark === "done") return;
      if (mark === "visiting") {
        throw new BoardError(`dependency cycle detected: ${[...trail, id].join(" -> ")}`);
      }
      state.set(id, "visiting");
      for (const dep of byId.get(id)?.deps || []) {
        if (!byId.has(dep)) throw new BoardError(`card ${id} depends on unknown card ${dep}`);
        visit(dep, [...trail, id]);
      }
      state.set(id, "done");
    };
    for (const card of this.cards) visit(card.id, []);
  }

  save({ merge = true } = {}) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      if (merge) this.cards = this.mergedWithDisk();
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ cards: this.cards }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      if (err instanceof BoardError) throw err;
      throw new BoardError(`board save failed: ${err.message}`, { cause: err });
    }
  }

  /**
   * Another process may have written since our load. Union both card sets
   * by id (newer updatedAt wins per card) so neither side loses work.
   */
  mergedWithDisk() {
    let disk = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (parsed && Array.isArray(parsed.cards)) disk = parsed.cards;
    } catch {
      return this.cards; // missing/unreadable: our in-memory state wins
    }
    const byId = new Map(disk.map((c) => [c.id, c]));
    for (const card of this.cards) {
      const existing = byId.get(card.id);
      if (!existing || (card.updatedAt || 0) >= (existing.updatedAt || 0)) byId.set(card.id, card);
    }
    const memoryIds = new Set(this.cards.map((c) => c.id));
    return [
      ...this.cards.map((c) => byId.get(c.id)),
      ...disk.filter((c) => !memoryIds.has(c.id)),
    ];
  }

  /** Re-read disk state so ids and statuses are never stale across processes. */
  async refresh() {
    this.loaded = false;
    await this.load();
  }

  nextSeq() {
    let max = 0;
    for (const card of this.cards) {
      const n = Number(String(card.id).replace(/^t/, ""));
      if (Number.isFinite(n)) max = Math.max(max, n);
    }
    return max + 1;
  }

  async createCard(input = {}) {
    await this.refresh();
    const {
      title, goal, scope, deps = [], tier = "standard", type = "task", baseSha = null,
      acceptance = [], verifyCommand = null, botId = null, maxTokens = null, maxCost = null,
      deliverable = "files",
    } = input;
    if (!["files", "report"].includes(deliverable)) {
      throw new BoardError(`unknown deliverable: ${deliverable} (expected files|report)`);
    }
    for (const [field, value] of [["maxTokens", maxTokens], ["maxCost", maxCost]]) {
      if (value != null && (!Number.isFinite(value) || value < 0)) {
        throw new BoardError(`${field} must be a non-negative number`);
      }
    }
    if (!title || !String(title).trim()) throw new BoardError("card title is required");
    if (!goal || !String(goal).trim()) throw new BoardError("card goal is required");
    if (!Array.isArray(scope) || !scope.length || scope.some((s) => !String(s).trim())) {
      throw new BoardError("card scope must be a non-empty list of paths");
    }
    for (const entry of scope) {
      const p = String(entry);
      const parts = p.split("/").filter(Boolean);
      if (p.startsWith("/") || parts.includes("..")) {
        throw new BoardError(`card scope entries must be paths inside the repo: ${p}`);
      }
    }
    if (!TIERS.includes(tier)) throw new BoardError(`unknown tier: ${tier} (expected ${TIERS.join("/")})`);
    const byId = new Map(this.cards.map((c) => [c.id, c]));
    for (const dep of deps) {
      if (!byId.has(dep)) throw new BoardError(`unknown dep: ${dep}`);
    }
    const card = {
      id: `t${this.nextSeq()}`,
      type,
      title: String(title).trim(),
      goal: String(goal).trim(),
      scope: scope.map((s) => String(s).replace(/^\.\//, "")),
      deps: [...new Set(deps)],
      botId: botId ? String(botId) : null,
      maxTokens: maxTokens ?? null,
      maxCost: maxCost ?? null,
      deliverable,
      publish: null,
      acceptance: Array.isArray(acceptance) ? acceptance.map((a) => String(a)) : [],
      verifyCommand: verifyCommand == null ? null : validateVerifyCommand(verifyCommand),
      tier,
      status: "queued",
      branch: null,
      baseSha,
      worktree: null,
      report: null,
      usage: null,
      activity: null,
      models: [],
      failReason: null,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.cards.push(card);
    try {
      this.assertAcyclic();
    } catch (err) {
      this.cards.pop();
      throw err;
    }
    this.save();
    this.#audit({
      actor: "board",
      type: "card_created",
      cardId: card.id,
      botId: card.botId,
      tier: card.tier,
      title: card.title,
      deps: card.deps,
      scope: card.scope,
      deliverable: card.deliverable,
    });
    return structuredClone(card);
  }

  getCard(id) {
    const card = this.cards.find((c) => c.id === id);
    if (!card) throw new BoardError(`card not found: ${id}`);
    return structuredClone(card);
  }

  listCards() {
    return structuredClone(this.cards);
  }

  async reset() {
    this.cards = [];
    this.save({ merge: false });
    this.loaded = true;
    this.#audit({ actor: "board", type: "board_reset" });
  }

  async setStatus(id, status, fields = {}) {
    await this.refresh();
    const card = this.cards.find((c) => c.id === id);
    if (!card) throw new BoardError(`card not found: ${id}`);
    const allowed = TRANSITIONS[card.status] || [];
    if (!allowed.includes(status)) {
      throw new BoardError(`illegal transition for ${id}: ${card.status} -> ${status}`);
    }
    const from = card.status;
    card.status = status;
    Object.assign(card, fields);
    card.updatedAt = this.now();
    this.save();
    this.#audit({
      actor: "board",
      type: "card_status",
      cardId: id,
      botId: card.botId || null,
      from,
      to: status,
      failReason: fields.failReason || null,
    });
    return structuredClone(card);
  }

  /** Cards left "running" — or stranded in "review" by a kill between the
   *  review and merged transitions — go back to "queued" so startup resumes
   *  them in their existing worktree/branch (commits ahead and dirty files
   *  survive). Loop guard: the 4th interruption blocks the card, so a card
   *  that crashes the server cannot restart-loop forever. */
  async sweepRunning(reason) {
    await this.refresh();
    const swept = [];
    const blocked = [];
    const transitions = [];
    for (const card of this.cards) {
      if (card.status !== "running" && card.status !== "review") continue;
      const from = card.status;
      const resumes = (card.resumes || 0) + 1;
      card.resumes = resumes;
      if (resumes > 3) {
        card.status = "blocked";
        card.failReason = `${reason} ${resumes} times — restart-loop guard`;
        blocked.push(card.id);
      } else {
        card.status = "queued";
        card.failReason = "";
      }
      card.updatedAt = this.now();
      swept.push(card.id);
      transitions.push({
        actor: "board",
        type: "card_status",
        cardId: card.id,
        botId: card.botId || null,
        from,
        to: card.status,
        failReason: card.failReason || null,
      });
    }
    if (swept.length) this.save();
    for (const event of transitions) this.#audit(event);
    if (swept.length) {
      this.#audit({ actor: "board", type: "board_swept", cardIds: swept, blockedIds: blocked, reason });
    }
    return swept;
  }

  /** Bookkeeping fields without a status transition (review rounds etc). */
  async updateCard(id, fields = {}) {
    await this.refresh();
    const card = this.cards.find((c) => c.id === id);
    if (!card) throw new BoardError(`card not found: ${id}`);
    Object.assign(card, fields, { updatedAt: this.now() });
    this.save();
    return structuredClone(card);
  }

  /** Merged deps satisfied and no running card overlapping the scope. */
  nextRunnable() {
    const byId = new Map(this.cards.map((c) => [c.id, c]));
    const running = this.cards.filter((c) => c.status === "running");
    return this.cards
      .filter((card) => card.status === "queued")
      .filter((card) => card.deps.every((dep) => byId.get(dep)?.status === "merged"))
      .filter((card) => !running.some((other) => scopesOverlap(card.scope, other.scope)))
      .map((card) => structuredClone(card));
  }
}
