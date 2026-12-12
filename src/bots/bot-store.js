// BotStore: the registry of bots the director can spawn. One bot = one named
// engine session bound to one folder (its repo). Persisted as JSON; names and
// paths are unique so a bot keeps a stable identity across restarts.

import fs from "node:fs";
import path from "node:path";

export class BotError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "BotError";
  }
}

export class BotStore {
  constructor({ file, now = Date.now }) {
    this.file = file;
    this.now = now;
    this.bots = [];
    this.loaded = false;
  }

  async load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") {
        this.bots = [];
        this.loaded = true;
        return this;
      }
      throw new BotError(`bots file unreadable: ${this.file} (${err.message})`, { cause: err });
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new BotError(`bots file is corrupt (parse failed): ${this.file}`, { cause: err });
    }
    if (!data || !Array.isArray(data.bots)) {
      throw new BotError(`bots file is corrupt (no bots array): ${this.file}`);
    }
    this.bots = data.bots;
    this.loaded = true;
    return this;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ bots: this.bots }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      throw new BotError(`bots save failed: ${err.message}`, { cause: err });
    }
  }

  nextSeq() {
    let max = 0;
    for (const bot of this.bots) {
      const n = Number(String(bot.id).replace(/^b/, ""));
      if (Number.isFinite(n)) max = Math.max(max, n);
    }
    return max + 1;
  }

  async createBot({ name, path: botPath, identity = "", root = null }) {
    if (!this.loaded) await this.load();
    const trimmed = String(name || "").trim();
    if (!trimmed) throw new BotError("bot name is required");
    if (!botPath || !String(botPath).trim()) throw new BotError("bot path is required");
    const resolved = path.resolve(String(botPath));
    if (this.bots.some((b) => b.name === trimmed)) throw new BotError(`bot name already exists: ${trimmed}`);
    if (this.bots.some((b) => b.path === resolved)) throw new BotError(`a bot already owns path: ${resolved}`);
    const bot = {
      id: `b${this.nextSeq()}`,
      name: trimmed,
      path: resolved,
      // Repo root this bot's folder lives in: equal to path for a repo-root
      // bot, an ancestor for a monorepo section bot (scopes stay repo-relative).
      root: root ? path.resolve(String(root)) : resolved,
      identity: String(identity || ""),
      // Per-bot model/thinking choice (null = default tier routing).
      modelProvider: null,
      modelId: null,
      thinkingLevel: null,
      createdAt: this.now(),
    };
    this.bots.push(bot);
    this.save();
    return structuredClone(bot);
  }

  /** Persist per-bot model/thinking choice. Omitted keys stay unchanged; null clears. */
  async setSelection(idOrName, selection) {
    if (!this.loaded) await this.load();
    const bot = this.bots.find((b) => b.id === idOrName || b.name === idOrName);
    if (!bot) throw new BotError(`bot not found: ${idOrName}`);
    if ("provider" in selection) bot.modelProvider = selection.provider ? String(selection.provider) : null;
    if ("modelId" in selection) bot.modelId = selection.modelId ? String(selection.modelId) : null;
    if ("thinkingLevel" in selection) bot.thinkingLevel = selection.thinkingLevel ? String(selection.thinkingLevel) : null;
    this.save();
    return structuredClone(bot);
  }

  getBot(idOrName) {
    const bot = this.bots.find((b) => b.id === idOrName || b.name === idOrName);
    if (!bot) throw new BotError(`bot not found: ${idOrName}`);
    return structuredClone(bot);
  }

  listBots() {
    return structuredClone(this.bots);
  }
}
