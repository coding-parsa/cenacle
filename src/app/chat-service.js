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
  constructor({ engine, session = new ChatSession() }) {
    this.engine = engine;
    this.session = session;
    this.subscribers = new Set();
    this.off = engine.onEvent((event) => this.receive(event));
  }

  receive(event) {
    this.session.apply(event);
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        // one broken subscriber must never take the engine down
      }
    }
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  start() {
    return this.engine.start();
  }

  async prompt(text) {
    this.receive({ type: "user_message", text });
    try {
      return await this.engine.prompt(text);
    } catch (err) {
      this.receive({ type: "engine_error", message: err.message });
      throw new PromptRejected(err.message, { cause: err });
    }
  }

  /** Correct the running turn: lands after the current tool batch, before the next model call. */
  async steer(text) {
    this.receive({ type: "user_message", text, kind: "steer" });
    try {
      return await this.engine.steer(text);
    } catch (err) {
      this.receive({ type: "engine_error", message: err.message });
      throw new PromptRejected(err.message, { cause: err });
    }
  }

  /** Drop everything queued; the removed texts come back so the UI can restore them. */
  async clearQueue() {
    const cleared = await this.engine.clearQueue();
    this.receive({ type: "queue_update", steering: [], followUp: [] });
    return cleared;
  }

  /** Start a fresh pi session. The old transcript stays on disk in pi's session file. */
  async newSession() {
    const result = await this.engine.newSession();
    if (result && result.cancelled) return { cancelled: true };
    this.receive({ type: "session_reset" });
    return { cancelled: false };
  }

  abort() {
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
    return { models, levels, selection: this.selection() };
  }

  setModel(provider, modelId) {
    return this.engine.setModel(provider, modelId);
  }

  setThinking(level) {
    return this.engine.setThinkingLevel(level);
  }

  snapshot() {
    return { ...this.session.snapshot(), selection: this.selection() };
  }

  async stop() {
    if (this.off) this.off();
    this.off = null;
    this.subscribers.clear();
    await this.engine.stop();
  }
}
