// ChatSession: the one aggregate. It owns the conversation the UI paints and
// knows nothing about pi, HTTP or processes. Adapters translate into the
// domain events applied here.

const isBlockDone = (block) => block.kind === "tool" || block.done === true;

export class ChatSession {
  /**
   * @param {{now?: () => number}} [opts]
   */
  constructor({ now = Date.now, maxMessages = Infinity } = {}) {
    this.now = now;
    this.maxMessages = maxMessages;
    /** @type {"idle"|"working"|"error"} */
    this.status = "idle";
    /** @type {Array<object>} */
    this.messages = [];
    this.queue = { steering: [], followUp: [] };
    this.seq = 0;
    this.toolSeq = 0;
    this.currentId = null;
  }

  nextId() {
    return `m${++this.seq}`;
  }

  trim() {
    while (this.messages.length > this.maxMessages) {
      const oldest = this.messages.findIndex((m) => m.id !== this.currentId);
      if (oldest < 0) break;
      this.messages.splice(oldest, 1);
    }
  }

  /** The message the next assistant block belongs to, created on demand. */
  currentMessage() {
    let message = this.messages.find((m) => m.id === this.currentId);
    if (!message) {
      message = { id: this.nextId(), role: "assistant", at: this.now(), blocks: [] };
      this.messages.push(message);
      this.currentId = message.id;
      this.trim();
    }
    return message;
  }

  addUser(text, { kind = "text" } = {}) {
    const message = {
      id: this.nextId(),
      role: "user",
      at: this.now(),
      blocks: [{ kind, text: String(text), done: true }],
    };
    this.messages.push(message);
    // Delivered now, so it leaves the queue snapshot (pi does not always
    // re-emit an empty queue_update for a prompt that started a run).
    const list = kind === "steer" ? this.queue.steering : this.queue.followUp;
    const at = list.indexOf(String(text));
    if (at >= 0) list.splice(at, 1);
    // A steer rides beside the running turn; it must not close the assistant
    // message the deltas are still landing in.
    if (kind !== "steer") this.currentId = null;
    this.trim();
    return message;
  }

  closeBlocks(message) {
    if (!message) return;
    for (const block of message.blocks) {
      if (block.kind === "text" || block.kind === "thinking") block.done = true;
    }
  }

  addNotice(level, text) {
    const block = { kind: "notice", level, text: String(text), done: true };
    if (this.currentId) {
      this.currentMessage().blocks.push(block);
      return;
    }
    this.messages.push({
      id: this.nextId(),
      role: "system",
      at: this.now(),
      blocks: [block],
    });
  }

  /** One content block of a given kind and content index, created on demand. */
  contentBlock(message, kind, index) {
    let block = message.blocks.find((b) => b.kind === kind && b.index === index);
    if (!block) {
      block = { kind, index, text: "", done: false };
      message.blocks.push(block);
    }
    return block;
  }

  findTool(callId) {
    for (const message of this.messages) {
      const block = message.blocks.find((b) => b.kind === "tool" && b.callId === callId);
      if (block) return block;
    }
    return null;
  }

  /**
   * @param {object} event one domain event (see docs/specs/minimal-v1.md)
   */
  apply(event) {
    switch (event.type) {
      case "session_reset":
        this.messages = [];
        this.queue = { steering: [], followUp: [] };
        this.status = "idle";
        this.currentId = null;
        return;
      case "user_message":
        this.addUser(event.text, {
          kind: event.kind === "steer" ? "steer" : event.kind === "retry" ? "retry" : "text",
        });
        return;
      case "turn_started":
        this.status = "working";
        this.currentId = null;
        this.currentMessage();
        return;
      case "text_delta":
        this.contentBlock(this.currentMessage(), "text", event.index ?? 0).text += event.text;
        return;
      case "text_end": {
        const block = this.contentBlock(this.currentMessage(), "text", event.index ?? 0);
        block.text = event.text;
        block.done = true;
        return;
      }
      case "thinking_delta":
        this.contentBlock(this.currentMessage(), "thinking", event.index ?? 0).text += event.text;
        return;
      case "thinking_end": {
        const block = this.contentBlock(this.currentMessage(), "thinking", event.index ?? 0);
        block.text = event.text;
        block.done = true;
        return;
      }
      case "tool_start": {
        const message = this.currentMessage();
        // An engine that omits call ids must not collapse distinct tools into
        // one block (transcript replay and malformed streams both hit this).
        const callId = event.callId ? String(event.callId) : `tool-${++this.toolSeq}`;
        if (this.findTool(callId)) return;
        message.blocks.push({
          kind: "tool",
          callId,
          name: event.name,
          args: event.args ?? {},
          output: "",
          status: "running",
          startedAt: this.now(),
          isError: false,
          durationMs: null,
          done: false,
        });
        return;
      }
      case "tool_update": {
        const tool = this.findTool(event.callId);
        if (tool) tool.output = event.output ?? tool.output;
        return;
      }
      case "tool_end": {
        // With no call id to match on, the end belongs to the oldest running tool.
        const tool =
          this.findTool(event.callId) ||
          (!event.callId
            ? this.messages.flatMap((m) => m.blocks).find((b) => b.kind === "tool" && b.status === "running")
            : null);
        if (!tool) return;
        tool.output = event.output ?? tool.output;
        tool.status = event.isError ? "error" : "ok";
        tool.isError = !!event.isError;
        tool.durationMs = event.durationMs ?? null;
        tool.done = true;
        return;
      }
      case "turn_ended":
        this.closeBlocks(this.messages.find((m) => m.id === this.currentId));
        this.currentId = null;
        return;
      case "settled":
        this.closeBlocks(this.messages.find((m) => m.id === this.currentId));
        this.currentId = null;
        this.status = "idle";
        return;
      case "queue_update":
        this.queue = {
          steering: [...(event.steering || [])],
          followUp: [...(event.followUp || [])],
        };
        return;
      case "notice":
        this.addNotice(event.level || "info", event.text);
        return;
      case "engine_status": {
        if (event.status === "working") {
          this.status = "working";
          return;
        }
        // The engine died or came back: whatever was mid-flight is interrupted,
        // never left "running" forever.
        this.status = event.status === "idle" ? "idle" : "error";
        const message = this.messages.find((m) => m.id === this.currentId);
        if (message) {
          for (const block of message.blocks) {
            if (block.kind === "tool" && block.status === "running") {
              block.status = "error";
              block.isError = true;
              block.done = true;
              block.output = `${block.output}[interrupted by engine restart]`;
            }
          }
          this.closeBlocks(message);
        }
        return;
      }
      case "engine_error":
        this.status = "error";
        this.addNotice("error", event.message);
        return;
      default:
        return;
    }
  }

  snapshot() {
    return structuredClone({
      status: this.status,
      messages: this.messages,
      queue: this.queue,
    });
  }
}

export { isBlockDone };
