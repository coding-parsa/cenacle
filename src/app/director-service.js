// DirectorService: the director is just another engine session with its own
// transcript. It plans and dispatches through the board tools; it never
// touches files itself (its system prompt says so, the worker owns the tree).

import { ChatSession } from "../core/chat.js";

export class DirectorService {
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
        // one broken subscriber must never take the director down
      }
    }
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  async start() {
    await this.engine.start();
    try {
      for (const event of await this.engine.history()) this.receive(event);
    } catch {
      // a fresh director has no history to replay
    }
  }

  prompt(text) {
    return this.engine.prompt(text);
  }

  snapshot() {
    return this.session.snapshot();
  }

  async stop() {
    if (this.off) this.off();
    this.off = null;
    this.subscribers.clear();
    await this.engine.stop();
  }
}
