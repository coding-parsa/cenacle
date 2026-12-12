// BotService: adds bots the way the user asked — by path, chat-first. The
// director calls addBot; this owns the mechanics: path allowlist, git init
// when the folder has none (with an initial commit so the board can run),
// secret files kept out of that first commit, then a pi engine session
// bound to the folder with the bot's identity as its system prompt add-on.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { BotError } from "../bots/bot-store.js";
import { ChatSession } from "../core/chat.js";

const execFileP = promisify(execFile);

export const GENERAL_BOT_ID = "__general";

async function git(cwd, args) {
  const { stdout } = await execFileP("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

const DEFAULT_IGNORES = [".env", ".env.*", "node_modules/", "__pycache__/"];

async function isRepo(dir) {
  try {
    await git(dir, ["rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

async function hasHead(dir) {
  try {
    await git(dir, ["rev-parse", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make a folder board-ready: create it if missing, git-init if needed, and
 * guarantee a HEAD commit (committing what is there, secrets excluded).
 * @returns {Promise<{initialized: boolean, committed: boolean}>}
 */
export async function prepareRepo(dir, botName = "bot") {
  fs.mkdirSync(dir, { recursive: true });
  const initialized = !(await isRepo(dir));
  if (initialized) {
    await git(dir, ["init", "-q", "-b", "main"]);
    await git(dir, ["config", "user.name", `Cenacle Bot ${botName}`]).catch(() => {});
    await git(dir, ["config", "user.email", "bot@cenacle.local"]).catch(() => {});
    const gitignore = path.join(dir, ".gitignore");
    const existing = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf8") : "";
    const missing = DEFAULT_IGNORES.filter((line) => !existing.split("\n").includes(line));
    if (missing.length) {
      fs.writeFileSync(gitignore, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
    }
  }
  let committed = false;
  if (!(await hasHead(dir))) {
    await git(dir, ["add", "-A"]);
    const staged = await git(dir, ["status", "--porcelain"]);
    if (staged) {
      await git(dir, ["commit", "-qm", "init workspace"]);
    } else {
      await git(dir, ["commit", "--allow-empty", "-qm", "init workspace"]);
    }
    committed = true;
  }
  return { initialized, committed };
}

export class BotService {
  /**
   * @param {{store: import("../bots/bot-store.js").BotStore, allowedRoots: string[],
   *   sessionRoot: string, engineFactory: (opts: object) => object, timeoutMs?: number}} opts
   */
  constructor({ store, allowedRoots, sessionRoot, engineFactory, timeoutMs = 10 * 60_000, general = null, historyTimeoutMs = 15_000, catalog = null, onEvent = null }) {
    this.onEvent = onEvent; // audit tap (observability only)
    this.store = store;
    this.allowedRoots = allowedRoots.map((r) => path.resolve(r));
    this.sessionRoot = sessionRoot;
    this.engineFactory = engineFactory;
    this.timeoutMs = timeoutMs;
    this.historyTimeoutMs = historyTimeoutMs;
    // Optional async () => ({models, levels}) catalog (the main engine's);
    // without it, options fall back to the bot engine's own catalog calls.
    this.catalog = catalog;
    this.engines = new Map();
    this.sendChains = new Map();
    this.transcripts = new Map();
    // The general bot (director of directors) is the main chat session, not a
    // stored specialist: it is offered for listings only, never messaged,
    // duplicated, or given cards as if it were a bot in the store.
    this.general = general
      ? {
          id: GENERAL_BOT_ID,
          name: String(general.name || "general"),
          path: path.resolve(String(general.path || "")),
          identity: String(general.identity || ""),
          general: true,
        }
      : null;
  }

  listGeneral() {
    return this.general ? { ...this.general } : null;
  }

  #audit(event) {
    try {
      this.onEvent?.(event);
    } catch {
      // a broken audit tap must never break bot chats
    }
  }

  assertNotGeneral(idOrName) {
    if (this.general && String(idOrName) === GENERAL_BOT_ID) {
      throw new BotError(
        "the general bot is the main chat itself (director of directors) — talk to it there, not via bot_send",
      );
    }
  }

  sessionFor(bot) {
    let wrapper = this.transcripts.get(bot.id);
    if (!wrapper) {
      wrapper = { chat: new ChatSession({ maxMessages: 200 }), loaded: false, loadPromise: null };
      this.transcripts.set(bot.id, wrapper);
    }
    return wrapper;
  }

  /** Serialize sends, history loads and session switches per bot (one live pi session each). */
  serialized(bot, fn) {
    const previous = this.sendChains.get(bot.id) || Promise.resolve();
    const run = previous.then(fn);
    this.sendChains.set(bot.id, run.catch(() => {}));
    return run;
  }

  /**
   * Replay pi's persisted history into the transcript once. The in-memory
   * chat only exists since this process started; without this, reopening a
   * bot after a restart shows an empty panel even though the conversation
   * is on disk. History replaces live-applied state (pi's get_messages
   * includes just-finished turns), so nothing duplicates.
   */
  async loadHistory(bot) {
    const wrapper = this.sessionFor(bot);
    if (wrapper.loaded) return;
    // One in-flight load per bot: concurrent reads share it instead of
    // queueing behind each other (and behind sends) on a slow/hung pi.
    if (!wrapper.loadPromise) {
      wrapper.loadPromise = this.runHistoryLoad(bot, wrapper).finally(() => {
        wrapper.loadPromise = null;
      });
    }
    return wrapper.loadPromise;
  }

  async runHistoryLoad(bot, wrapper) {
    const engine = this.engineFor(bot);
    if (typeof engine.history !== "function") {
      wrapper.loaded = true; // test doubles without history: live chat is all there is
      return;
    }
    let events;
    let timer = null;
    try {
      // Bounded: a hung pi start/history must never hold the bot's queue
      // (transcript reads serialize with sends) indefinitely.
      events = await Promise.race([
        (async () => {
          await engine.start();
          return engine.history();
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("history load timed out")), this.historyTimeoutMs);
        }),
      ]);
    } catch {
      return; // stay unloaded: the next read retries, sends are not held beyond the timeout
    } finally {
      if (timer) clearTimeout(timer);
    }
    wrapper.loaded = true;
    if (!events.length) return;
    const fresh = new ChatSession({ maxMessages: 200 });
    for (const event of events) fresh.apply(event);
    wrapper.chat = fresh;
  }

  async transcript(idOrName) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    const wrapper = this.sessionFor(bot);
    // Fast path once history is loaded: return the live snapshot immediately
    // instead of queueing behind an in-flight exchange. Live events keep
    // applying to this chat, so polls during a reply show the user message
    // and partial text as they happen rather than after the whole reply.
    if (!wrapper.loaded) {
      await this.serialized(bot, () => this.loadHistory(bot));
    }
    return this.sessionFor(bot).chat.snapshot();
  }

  /** Conversation files pi has for this bot, newest first (read from disk, no engine start). Paged like the main list. */
  async listBotSessions(idOrName, limit = 25) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    const engine = this.engineFor(bot);
    const map = (s) => ({
      file: s.file,
      id: s.id || null,
      name: s.name || null,
      messages: s.messages || 0,
      mtime: s.mtime || 0,
    });
    if (typeof engine.listSessionsPage === "function") {
      const page = await engine.listSessionsPage(limit);
      return { sessions: (page.sessions || []).map(map), total: page.total ?? (page.sessions || []).length };
    }
    if (typeof engine.listSessions !== "function") return { sessions: [], total: 0 };
    const all = await engine.listSessions();
    const n = Number(limit);
    const shown = Number.isFinite(n) && n > 0 ? all.slice(0, Math.floor(n)) : all;
    return { sessions: shown.map(map), total: all.length };
  }

  /** Switch the bot's live pi session to another conversation file and return its transcript. */
  async switchBotSession(idOrName, file) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    return this.serialized(bot, async () => {
      const engine = this.engineFor(bot);
      if (engine.isStreaming) {
        throw new BotError(`bot ${bot.name} is busy — wait for its reply before switching sessions`);
      }
      if (typeof engine.switchSession !== "function") {
        throw new BotError(`bot ${bot.name} cannot switch sessions`);
      }
      await engine.start().catch(() => {});
      const result = await engine.switchSession(file); // validates the file stays inside the bot's session dir
      this.#audit({ actor: "bot", type: "bot_session_switched", botId: bot.id, botName: bot.name, cancelled: !!result?.cancelled });
      const wrapper = this.sessionFor(bot);
      if (result?.cancelled) {
        // pi stayed on the current session: keep its transcript as-is.
        await this.loadHistory(bot);
        return { cancelled: true, snapshot: wrapper.chat.snapshot() };
      }
      wrapper.chat = new ChatSession({ maxMessages: 200 });
      wrapper.loaded = false;
      await this.loadHistory(bot);
      return { cancelled: false, snapshot: wrapper.chat.snapshot() };
    });
  }

  /**
   * Compact the bot's live pi conversation in place: pi summarizes the
   * history (context drops to a few thousand tokens) and the SAME session
   * continues with its memory intact — unlike a fresh start, nothing is
   * discarded to zero. The display transcript resets to look like a new
   * chat (only the compacted notice remains); failures keep it intact.
   */
  async compactBotSession(idOrName) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    return this.serialized(bot, async () => {
      const engine = this.engineFor(bot);
      if (engine.isStreaming) {
        throw new BotError(`bot ${bot.name} is busy — wait for its reply before compacting`);
      }
      if (typeof engine.compact !== "function") {
        throw new BotError(`bot ${bot.name} cannot compact`);
      }
      const wrapper = this.sessionFor(bot);
      if (!wrapper.loaded) await this.loadHistory(bot); // notice must land on the loaded transcript
      await engine.start().catch(() => {});
      try {
        const result = await engine.compact();
        this.#audit({
          actor: "bot",
          type: "bot_compacted",
          botId: bot.id,
          botName: bot.name,
          tokensBefore: result?.tokensBefore ?? null,
          estimatedTokensAfter: result?.estimatedTokensAfter ?? null,
        });
        wrapper.chat.apply({ type: "session_reset" }); // look like a new chat…
        wrapper.chat.apply({
          type: "notice",
          level: "info",
          text: `compacted: ${result?.tokensBefore ?? "?"} → ~${result?.estimatedTokensAfter ?? "?"} tokens`,
        }); // …while the pi session continues summarized in place
      } catch (err) {
        wrapper.chat.apply({ type: "notice", level: "warning", text: `compact skipped: ${err.message}` });
        throw err;
      }
      return { compacted: true, snapshot: wrapper.chat.snapshot() };
    });
  }

  assertAllowed(rawPath) {
    const resolved = path.resolve(String(rawPath || ""));
    // resolve symlinks of the nearest existing ancestor, then re-append the rest
    let existing = resolved;
    const rest = [];
    while (!fs.existsSync(existing)) {
      rest.unshift(path.basename(existing));
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    let real = existing;
    try {
      real = fs.realpathSync(existing);
    } catch {
      // keep the lexical path
    }
    const candidate = path.join(real, ...rest);
    const ok = this.allowedRoots.some((root) => candidate === root || candidate.startsWith(`${root}/`));
    if (!ok) {
      throw new BotError(`path is outside the allowed roots (${this.allowedRoots.join(", ")}): ${rawPath}`);
    }
    return candidate;
  }

  async addBot({ name, path: botPath, identity = "" }) {
    const resolved = this.assertAllowed(botPath);
    const harnessData = [this.sessionRoot, path.dirname(this.store.file)];
    if (harnessData.some((p) => resolved === p || p.startsWith(`${resolved}/`))) {
      throw new BotError(`bot path is an ancestor of harness data (roots and data dirs cannot be claimed): ${resolved}`);
    }
    if (this.general && resolved === this.general.path) {
      throw new BotError(`that folder is the general bot (director of directors) — it already directs it: ${resolved}`);
    }
    if (this.general && String(name || "") === this.general.name) {
      throw new BotError(`a bot named "${this.general.name}" already exists — it is the general bot (director of directors)`);
    }
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      throw new BotError(`bot path is not a directory: ${resolved}`);
    }
    const effectiveIdentity =
      identity && String(identity).trim()
        ? String(identity)
        : `You are ${name}, the director of ${resolved}. You plan work in this repo into board cards (they run in this repo by default), run them with the board tools, and report results honestly. You never edit files yourself — workers do. If a card fails, report it; do not retry the same card more than once. If the user asks about errors in this chat, check self_ui_snapshot first and answer from what it shows. REPORTING: your chat text is the user's window (the board sidebar already shows card states) — speak to the user ONLY for a decision they must make, a blocker needing them, or work they asked for finishing/hitting a real risk; keep it to 1-3 short lines, never narrate tool calls, never paste card reports verbatim (summarize in at most 5 bullets and name the card). Routine board updates are handled silently: end the turn with NO message when nothing needs the user.`;
    const root = await this.repoRootFor({ path: resolved });
    const bot = await this.store.createBot({ name, path: resolved, identity: effectiveIdentity, root });
    try {
      const prepared = await prepareRepo(resolved, bot.name);
      this.#audit({ actor: "bot", type: "bot_created", botId: bot.id, botName: bot.name, path: resolved, root: root || null });
      return { ...bot, ...prepared };
    } catch (err) {
      // registration without a usable repo would strand the bot; roll it back
      this.store.bots = this.store.bots.filter((b) => b.id !== bot.id);
      this.store.save();
      throw err;
    }
  }

  listBots() {
    return this.store.listBots();
  }

  /**
   * The git toplevel containing a bot's folder (itself for repo-root bots,
   * an ancestor for monorepo section bots). Stored at creation; computed
   * dynamically for records predating the root field. Falls back to the
   * bot's own path when the folder is not (yet) in a repo.
   */
  async repoRootFor(bot) {
    const botPath = path.resolve(String(bot?.path || ""));
    if (bot?.root) return path.resolve(String(bot.root));
    if (!botPath || !fs.existsSync(botPath)) return botPath;
    try {
      const top = await git(botPath, ["rev-parse", "--show-toplevel"]);
      if (!top) return botPath;
      try {
        return fs.realpathSync(top);
      } catch {
        return top;
      }
    } catch {
      return botPath;
    }
  }

  /** HEAD sha of the bot's repo, or null when it has no commit yet. */
  async headSha(idOrName) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    try {
      return await git(bot.path, ["rev-parse", "HEAD"]);
    } catch {
      return null;
    }
  }

  engineFor(bot) {
    let engine = this.engines.get(bot.id);
    if (engine) return engine;
    // A section bot chats from its folder, but its cards execute at the repo
    // root with repo-relative scopes — say so, or it will scope cards wrong.
    const relHome =
      bot.root && bot.path !== bot.root
        ? path.relative(bot.root, bot.path).split(path.sep).join("/")
        : "";
    const homeNote =
      relHome && !relHome.startsWith("..")
        ? `\nYou are a SECTION BOT: an independent director for one section of a bigger repo. Your folder is ${relHome}/ inside the repo at ${bot.root}. Card scopes are paths relative to the repo root — keep your cards under ${relHome}/ unless the user asks otherwise.`
        : "";
    engine = this.engineFactory({
      name: bot.name,
      cwd: bot.path,
      sessionDir: path.join(this.sessionRoot, bot.id),
      appendSystemPrompt: `${bot.identity || ""}${homeNote}`.trim() || undefined,
      botId: bot.id,
      tier: "standard",
      // A stored explicit choice wins over tier routing at creation time.
      model: bot.modelProvider && bot.modelId ? `${bot.modelProvider}/${bot.modelId}` : null,
      thinking: bot.thinkingLevel || null,
    });
    this.engines.set(bot.id, engine);
    this.sessionFor(bot); // ensure the wrapper exists before events land
    engine.onEvent((event) => this.sessionFor(bot).chat.apply(event));
    return engine;
  }

  storedSelection(bot) {
    return {
      model: bot.modelProvider && bot.modelId ? { provider: bot.modelProvider, id: bot.modelId } : null,
      thinkingLevel: bot.thinkingLevel || null,
    };
  }

  /** Everything the bot view's model/thinking pickers need (mirrors the main chat options). */
  async optionsForBot(idOrName) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    let models;
    let levels;
    if (this.catalog) {
      ({ models, levels } = await this.catalog());
    } else {
      const engine = this.engineFor(bot);
      [models, levels] = await Promise.all([engine.availableModels(), engine.availableThinkingLevels()]);
    }
    const live = this.engines.get(bot.id);
    const liveSelection = live?.selectionSnapshot?.();
    return { models: models || [], levels: levels || ["off"], selection: liveSelection?.model ? liveSelection : this.storedSelection(bot) };
  }

  /** Persist + (when the engine is live) apply a model choice. */
  async setBotModel(idOrName, provider, modelId) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    const live = this.engines.get(bot.id);
    let selection;
    if (live && typeof live.setModel === "function") {
      await live.start().catch(() => {});
      selection = await live.setModel(provider, modelId);
      await this.store.setSelection(bot.id, { provider, modelId });
    } else {
      await this.store.setSelection(bot.id, { provider, modelId });
      selection = this.storedSelection(this.store.getBot(bot.id));
    }
    this.#audit({ actor: "bot", type: "bot_model_changed", botId: bot.id, botName: bot.name, provider, modelId });
    return selection;
  }

  /** Persist + (when the engine is live) apply a thinking choice. */
  async setBotThinking(idOrName, level) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    const live = this.engines.get(bot.id);
    let selection;
    if (live && typeof live.setThinkingLevel === "function") {
      await live.start().catch(() => {});
      selection = await live.setThinkingLevel(level);
      await this.store.setSelection(bot.id, { thinkingLevel: level });
    } else {
      await this.store.setSelection(bot.id, { thinkingLevel: level });
      selection = this.storedSelection(this.store.getBot(bot.id));
    }
    this.#audit({ actor: "bot", type: "bot_thinking_changed", botId: bot.id, botName: bot.name, thinkingLevel: level });
    return selection;
  }

  async send(idOrName, message, { source = "user" } = {}) {
    this.assertNotGeneral(idOrName);
    const bot = this.store.getBot(idOrName);
    if (!fs.existsSync(bot.path)) {
      throw new BotError(`bot folder is missing: ${bot.path}`);
    }
    // One in-flight exchange per bot: settled events are broadcast, so two
    // concurrent sends would resolve each other with the wrong reply.
    return this.serialized(bot, () => this.exchange(bot, message, source));
  }

  async exchange(bot, message, source = "user") {
    const engine = this.engineFor(bot);
    let lastText = "";
    let settle;
    const settled = new Promise((resolve) => {
      settle = resolve;
    });
    const off = engine.onEvent((event) => {
      if (event.type === "text_end" && event.text) lastText = event.text;
      if (event.type === "settled") settle(event);
    });
    let timer = null;
    try {
      await engine.start();
      const timedOut = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new BotError(`bot ${bot.name} timed out`)), this.timeoutMs);
      });
      await engine.prompt(String(message));
      await Promise.race([settled, timedOut]);
      this.#audit({
        actor: "bot",
        type: "bot_message_sent",
        botId: bot.id,
        botName: bot.name,
        source,
        chars: String(message).length,
        preview: String(message).slice(0, 200),
        replyChars: lastText.length,
      });
      return lastText.slice(0, 8000);
    } catch (err) {
      this.#audit({ actor: "bot", type: "bot_message_failed", botId: bot.id, botName: bot.name, source, chars: String(message).length, error: err.message });
      throw err;
    } finally {
      off();
      if (timer) clearTimeout(timer);
    }
  }

  async stopAll() {
    for (const engine of this.engines.values()) await engine.stop().catch(() => {});
    this.engines.clear();
  }
}
