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

const scopesOverlap = (a, b) => {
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
  constructor({ file, now = Date.now }) {
    this.file = file;
    this.now = now;
    this.cards = [];
    this.loaded = false;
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

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ cards: this.cards }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      throw new BoardError(`board save failed: ${err.message}`, { cause: err });
    }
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
    if (!this.loaded) await this.load();
    const {
      title, goal, scope, deps = [], tier = "standard", type = "task", baseSha = null,
      acceptance = [], verifyCommand = null, botId = null,
    } = input;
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
      acceptance: Array.isArray(acceptance) ? acceptance.map((a) => String(a)) : [],
      verifyCommand: Array.isArray(verifyCommand) && verifyCommand.length ? verifyCommand.map(String) : null,
      tier,
      status: "queued",
      branch: null,
      baseSha,
      worktree: null,
      report: null,
      usage: null,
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
    if (!this.loaded) await this.load();
    this.cards = [];
    this.save();
  }

  async setStatus(id, status, fields = {}) {
    if (!this.loaded) await this.load();
    const card = this.cards.find((c) => c.id === id);
    if (!card) throw new BoardError(`card not found: ${id}`);
    const allowed = TRANSITIONS[card.status] || [];
    if (!allowed.includes(status)) {
      throw new BoardError(`illegal transition for ${id}: ${card.status} -> ${status}`);
    }
    card.status = status;
    Object.assign(card, fields);
    card.updatedAt = this.now();
    this.save();
    return structuredClone(card);
  }

  /** Cards left "running" by a dead process become blocked, never silently resumed. */
  async sweepRunning(reason) {
    if (!this.loaded) await this.load();
    const swept = [];
    for (const card of this.cards) {
      if (card.status !== "running") continue;
      card.status = "blocked";
      card.failReason = reason;
      card.updatedAt = this.now();
      swept.push(card.id);
    }
    if (swept.length) this.save();
    return swept;
  }

  /** Bookkeeping fields without a status transition (review rounds etc). */
  async updateCard(id, fields = {}) {
    if (!this.loaded) await this.load();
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
