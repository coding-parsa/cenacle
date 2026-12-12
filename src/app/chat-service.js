// ChatService: the use cases the web layer calls. It joins the ChatSession
// aggregate to an AgentEngine and fans domain events out to subscribers (SSE).

import { ChatSession } from "../core/chat.js";

export class PromptRejected extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "PromptRejected";
  }
}

export class ChatService {
  /**
   * @param {{engine: import("../core/ports.js").AgentEngine, session?: ChatSession}} deps
   */
  constructor({
    engine,
    session = new ChatSession(),
    compactionThresholdTokens = null,
    onQueueChange = null,
    maxRetries = 2,
    retryDelayMs = 0,
    onEvent = null,
  }) {
    this.onEvent = onEvent; // audit tap (observability only)
    this.engine = engine;
    this.session = session;
    this.onQueueChange = onQueueChange;
    this.subscribers = new Set();
    this.compactionThresholdTokens = compactionThresholdTokens;
    this.compactionPromise = Promise.resolve();
    this.stats = null;
    this.statsPromise = Promise.resolve();
    this.pendingSteers = [];
    this.engineDown = false;
    this.recoveryPromise = Promise.resolve();
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
    this.lastUserText = null;
    this.retryCount = 0;
    this.retrying = false;
    this.retryPromise = Promise.resolve();
    this.errorSinceUser = false;
    this.off = engine.onEvent((event) => this.receive(event));
  }

  receive(event) {
    // A user message enters the transcript only when pi delivers it
    // (message_start). If we sent it as a steer, mark it as one.
    if (event.type === "user_message") {
      const at = this.pendingSteers.indexOf(event.text);
      // A retry re-send is our own echo of the prompt, not a new thing the
      // user said: mark it so the UI renders it muted instead of a fresh bubble.
      const isRetry = this.retrying && at < 0;
      event = { ...event, kind: at >= 0 ? "steer" : isRetry ? "retry" : event.kind };
      if (at >= 0) this.pendingSteers.splice(at, 1);
      if (this.retrying) {
        this.retrying = false;
      } else {
        this.lastUserText = event.text;
        this.retryCount = 0;
      }
    }
    if (event.type === "notice" && event.level === "error") {
      this.errorSinceUser = true;
    }
    if (event.type === "settled" && !this.errorSinceUser) {
      // A clean settle retires the prompt; narration text_end must not,
      // or a provider error later in the same turn finds nothing to retry.
      this.lastUserText = null;
      this.retryCount = 0;
    }
    if (event.type === "settled") this.errorSinceUser = false;
    this.session.apply(event);
    if ((event.type === "queue_update" || event.type === "user_message") && this.onQueueChange) {
      try {
        this.onQueueChange(structuredClone(this.session.queue));
      } catch {
        // persistence must never take the chat down
      }
    }
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        // one broken subscriber must never take the engine down
      }
    }
    if (event.type === "engine_status" && (event.status === "error" || event.status === "offline")) {
      this.engineDown = true;
    }
    if (event.type === "engine_status" && event.status === "idle" && this.engineDown) {
      this.engineDown = false;
      this.recoverQueue();
    }
    if (event.type === "settled") {
      this.refreshStats();
      this.maybeCompact();
    }
    // A model/provider error (not an engine crash, which the engine layer
    // already recovers): re-send the delivered prompt a bounded number of
    // times. pi's own retries and the router chain run inside each attempt.
    if (event.type === "notice" && event.level === "error") this.maybeRetry();
  }

  maybeRetry() {
    if (!this.lastUserText || this.retryCount >= this.maxRetries) return this.retryPromise;
    const text = this.lastUserText;
    this.retryCount += 1;
    const attempt = this.retryCount;
    this.retryPromise = this.retryPromise.then(async () => {
      if (this.retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      if (this.lastUserText !== text) return; // superseded or aborted meanwhile
      this.receive({
        type: "notice",
        level: "warning",
        text: `provider error — retrying (${attempt}/${this.maxRetries})`,
      });
      this.retrying = true;
      await this.engine.prompt(text).catch(() => {});
    });
    return this.retryPromise;
  }

  /**
   * The engine died and came back. Its in-memory queue died with it, so
   * re-send what our snapshot still held — steers stay steers (still in
   * pendingSteers), follow-ups go back through prompt.
   */
  recoverQueue() {
    this.recoveryPromise = this.recoveryPromise.then(async () => {
      const followUps = [...this.session.queue.followUp];
      const steers = [...this.pendingSteers];
      if (!followUps.length && !steers.length) {
        this.receive({ type: "notice", level: "info", text: "engine recovered" });
        return;
      }
      this.receive({ type: "queue_update", steering: [], followUp: [] });
      this.receive({
        type: "notice",
        level: "warning",
        text: `engine recovered — re-sent ${steers.length + followUps.length} queued message(s)`,
      });
      for (const text of steers) await this.engine.steer(text).catch(() => {});
      for (const text of followUps) await this.engine.prompt(text).catch(() => {});
    });
    return this.recoveryPromise;
  }

  /** Cache pi's session stats for the header; failures leave the last reading. */
  refreshStats() {
    if (!this.engine.sessionStats) return this.statsPromise;
    this.statsPromise = (async () => {
      try {
        const data = await this.engine.sessionStats();
        const usage = (data && data.contextUsage) || {};
        this.stats = {
          contextTokens: usage.tokens ?? null,
          contextWindow: usage.contextWindow ?? null,
          percent: usage.percent ?? null,
          cost: data && data.cost != null ? data.cost : 0,
        };
        this.receive({ type: "stats", stats: this.stats });
      } catch {
        // the header keeps the last reading; the next settle refreshes it
      }
    })();
    return this.statsPromise;
  }

  setCompactionThreshold(value) {
    this.compactionThresholdTokens = value == null ? null : Number(value);
  }

  /**
   * Our compaction policy, checked at the end of a run (settled): when the
   * live context estimate passes the threshold, ask pi to compact once.
   * pi's own auto-compaction stays untouched; this is only the tripwire.
   */
  async doCompact() {
    return this.engine.compact();
  }

  compactedNotice(result) {
    this.receive({
      type: "notice",
      level: "info",
      text: `compacted: ${result.tokensBefore} → ~${result.estimatedTokensAfter} tokens`,
    });
  }

  skipCompactNotice(err) {
    this.receive({ type: "notice", level: "warning", text: `auto-compact skipped: ${err.message}` });
  }

  maybeCompact() {
    const threshold = this.compactionThresholdTokens;
    if (!threshold || !this.engine.sessionStats || !this.engine.compact) return this.compactionPromise;
    if (this.compacting) return this.compactionPromise;
    this.compacting = true;
    this.compactionPromise = (async () => {
      try {
        const stats = await this.engine.sessionStats();
        const tokens = stats && stats.contextUsage ? stats.contextUsage.tokens : null;
        if (tokens == null || tokens <= threshold) return;
        this.compactedNotice(await this.doCompact());
      } catch (err) {
        this.skipCompactNotice(err);
      } finally {
        this.compacting = false;
      }
    })();
    return this.compactionPromise;
  }

  /**
   * Compact on demand (the header's "new" button): summarize in place and
   * continue the same conversation — never a fresh start from zero — while
   * the display resets to look like a new chat. Refuses
   * while a reply is working or a compaction is already running; pi's own
   * refusals (e.g. session too small) surface as a warning notice + throw.
   */
  async compactNow() {
    if (this.snapshot().status === "working") {
      throw new Error("agent is busy — wait for the current reply before compacting");
    }
    if (this.compacting) throw new Error("agent is busy — compaction already running");
    if (!this.engine.compact) throw new Error("engine cannot compact");
    this.compacting = true;
    this.compactionPromise = (async () => {
      try {
        const result = await this.doCompact();
        this.#audit({
          actor: "general",
          type: "chat_compacted",
          source: "manual",
          tokensBefore: result?.tokensBefore ?? null,
          estimatedTokensAfter: result?.estimatedTokensAfter ?? null,
        });
        // Look like a new chat: clear the display transcript (the pi
        // session itself continues in place with the summarized context).
        this.receive({ type: "session_reset" });
        this.compactedNotice(result);
        this.refreshStats();
        return result;
      } catch (err) {
        this.skipCompactNotice(err);
        throw err;
      } finally {
        this.compacting = false;
      }
    })();
    return this.compactionPromise;
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  start() {
    return this.engine.start();
  }

  #audit(event) {
    try {
      this.onEvent?.(event);
    } catch {
      // a broken audit tap must never break the chat
    }
  }

  async prompt(text, { source = "user" } = {}) {
    // Not added here: pi echoes the message when the run actually starts
    // (message_start). A queued follow-up stays only in the queue panel.
    // `source` distinguishes the human's own prompts from synthetic ones
    // (board-watcher wakes, queue restores) in the audit log.
    this.#audit({
      actor: "general",
      type: "chat_prompt",
      source,
      chars: String(text).length,
      preview: String(text).slice(0, 200),
    });
    try {
      return await this.engine.prompt(text);
    } catch (err) {
      this.#audit({ actor: "general", type: "chat_error", source, message: err.message });
      this.receive({ type: "engine_error", message: err.message });
      throw new PromptRejected(err.message, { cause: err });
    }
  }

  /** Correct the running turn: lands after the current tool batch, before the next model call. */
  async steer(text) {
    this.pendingSteers.push(text);
    try {
      return await this.engine.steer(text);
    } catch (err) {
      const at = this.pendingSteers.indexOf(text);
      if (at >= 0) this.pendingSteers.splice(at, 1);
      this.receive({ type: "engine_error", message: err.message });
      throw new PromptRejected(err.message, { cause: err });
    }
  }

  /** Drop everything queued; the removed texts come back so the UI can restore them. */
  async clearQueue() {
    const cleared = await this.engine.clearQueue();
    this.pendingSteers = [];
    this.receive({ type: "queue_update", steering: [], followUp: [] });
    return cleared;
  }

  /**
   * Re-send a queue persisted before a server restart. pi keeps its queue
   * only in memory, so this is the one piece of state we own on disk.
   */
  async restoreQueue(queue) {
    const steering = (queue && queue.steering) || [];
    const followUp = (queue && queue.followUp) || [];
    if (!steering.length && !followUp.length) return;
    this.pendingSteers.push(...steering);
    this.receive({ type: "queue_update", steering: [...steering], followUp: [...followUp] });
    for (const text of steering) await this.engine.steer(text).catch(() => {});
    for (const text of followUp) await this.engine.prompt(text).catch(() => {});
    this.receive({
      type: "notice",
      level: "warning",
      text: `restored ${steering.length + followUp.length} queued message(s) after restart`,
    });
    this.#audit({ actor: "general", type: "chat_restored", count: steering.length + followUp.length });
  }

  /** Paged session list ({sessions, total}); limit 0 = all. Default page: newest 25. */
  async listSessions(limit = 25) {
    if (typeof this.engine.listSessionsPage === "function") {
      return this.engine.listSessionsPage(limit);
    }
    if (typeof this.engine.listSessions !== "function") return { sessions: [], total: 0 };
    const all = await this.engine.listSessions();
    const n = Number(limit);
    const shown = Number.isFinite(n) && n > 0 ? all.slice(0, Math.floor(n)) : all;
    return { sessions: shown, total: all.length };
  }

  assertIdle(action) {
    if (this.session.status === "working") {
      throw new Error(`agent is busy — stop the current turn before ${action}`);
    }
  }

  /** Switch to another stored session; pi may cancel (extension veto). */
  async switchSession(file) {
    this.assertIdle("switching sessions");
    const result = await this.engine.switchSession(file);
    if (result && result.cancelled) return { cancelled: true };
    this.pendingSteers = [];
    this.receive({ type: "session_reset" });
    this.#audit({ actor: "general", type: "chat_session_switched", file: String(file) });
    try {
      for (const event of await this.engine.history()) this.receive(event);
    } catch {
      // a switched session with unreadable history still starts clean
    }
    return { cancelled: false };
  }

  /** Start a fresh pi session. The old transcript stays on disk in pi's session file. */
  async newSession() {
    this.assertIdle("starting a new session");
    const result = await this.engine.newSession();
    if (result && result.cancelled) return { cancelled: true };
    this.pendingSteers = [];
    this.receive({ type: "session_reset" });
    this.#audit({ actor: "general", type: "chat_session_new" });
    return { cancelled: false };
  }

  abort() {
    this.lastUserText = null;
    this.retryCount = 0;
    return this.engine.abort();
  }

  history() {
    return this.engine.history();
  }

  selection() {
    return this.engine.selectionSnapshot ? this.engine.selectionSnapshot() : null;
  }

  /** Everything the model/thinking pickers need, in one round trip. */
  async options() {
    const [models, levels] = await Promise.all([
      this.engine.availableModels(),
      this.engine.availableThinkingLevels(),
    ]);
    return { models, levels, selection: this.selection(), compactionThresholdTokens: this.compactionThresholdTokens };
  }

  setModel(provider, modelId) {
    return this.engine.setModel(provider, modelId);
  }

  setThinking(level) {
    return this.engine.setThinkingLevel(level);
  }

  snapshot() {
    return {
      ...this.session.snapshot(),
      selection: this.selection(),
      compactionThresholdTokens: this.compactionThresholdTokens,
      stats: this.stats,
    };
  }

  async stop() {
    if (this.off) this.off();
    this.off = null;
    this.subscribers.clear();
    await this.engine.stop();
  }
}
