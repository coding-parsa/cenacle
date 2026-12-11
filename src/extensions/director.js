// Director tools: pi extension giving the director session access to the
// board through the same HTTP doors the UI uses. The board stays the single
// source of truth; this file only translates tool calls into HTTP calls.

const baseUrl = process.env.PIDESK_MINI_HTTP || `http://127.0.0.1:${process.env.PIDESK_MINI_PORT || 5190}`;
const pollMs = () => Number(process.env.PIDESK_MINI_DIRECTOR_POLL_MS || 2000);
const runTimeoutMs = () => Number(process.env.PIDESK_MINI_DIRECTOR_TIMEOUT_MS || 15 * 60_000);

const result = (text) => ({ content: [{ type: "text", text }], details: {} });

async function call(path, init) {
  try {
    const response = await fetch(`${baseUrl}${path}`, init);
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  } catch (err) {
    return { status: 0, body: { error: `board unavailable: ${err.message}` } };
  }
}

const jsonInit = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const summarize = (card) =>
  `${card.id} [${card.status}] (${card.tier}) ${card.title} — scope: ${(card.scope || []).join(", ")}` +
  (card.failReason ? ` — FAILED: ${card.failReason}` : "");

export default function directorTools(pi) {
  pi.registerTool({
    name: "board_list_cards",
    label: "List board cards",
    description: "List every card on the director board with its status, tier and scope.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const { status, body } = await call("/api/board");
      if (status !== 200) return result(`board unavailable (HTTP ${status}): ${body.error || ""}`);
      const cards = body.cards || [];
      return result(cards.length ? cards.map(summarize).join("\n") : "The board is empty.");
    },
  });

  pi.registerTool({
    name: "board_create_card",
    label: "Create board card",
    description:
      "Create a card for one worker: title, goal, the exact file scope it may touch, its tier (fast|standard|strong) and optional deps (already-created card ids). botId optionally binds it to a bot's repo (see bot_list). deliverable=report for research/proposal tasks whose output is the worker's report text, not files.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        goal: { type: "string" },
        scope: { type: "array", items: { type: "string" } },
        tier: { type: "string", enum: ["fast", "standard", "strong"] },
        deps: { type: "array", items: { type: "string" } },
        botId: { type: "string" },
        deliverable: { type: "string", enum: ["files", "report"] },
      },
      required: ["title", "goal", "scope"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const payload = { ...params };
      if (!payload.botId && process.env.PIDESK_MINI_BOT_ID) payload.botId = process.env.PIDESK_MINI_BOT_ID;
      const { status, body } = await call("/api/board/cards", jsonInit(payload));
      if (status !== 201) return result(`create failed (HTTP ${status}): ${body.error || ""}`);
      return result(`created ${body.card.id} (${body.card.status}): ${body.card.title}`);
    },
  });

  pi.registerTool({
    name: "board_run_card",
    label: "Run board card",
    description:
      "Run one queued card to completion (worker + merge) and wait for its terminal status. Returns merged, failed or blocked with the reason.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" }, wait: { type: "boolean" } },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      const started = await call(`/api/board/cards/${encodeURIComponent(params.id)}/run`, { method: "POST" });
      if (started.status !== 202) {
        return result(`run refused (HTTP ${started.status}): ${started.body.error || ""}`);
      }
      if (params.wait === false) {
        return result(`started ${params.id} — it runs in the background; you will be woken via a board update when it finishes. End your turn now.`);
      }
      const deadline = Date.now() + runTimeoutMs();
      let consecutiveFailures = 0;
      while (Date.now() < deadline) {
        if (signal?.aborted) return result(`card ${params.id}: run aborted by user`);
        await new Promise((resolve) => setTimeout(resolve, pollMs()));
        const { status, body } = await call("/api/board");
        if (status !== 200) {
          consecutiveFailures += 1;
          if (consecutiveFailures >= 5) {
            return result(`card ${params.id}: board unavailable (${body.error || `HTTP ${status}`})`);
          }
          continue;
        }
        consecutiveFailures = 0;
        const card = (body.cards || []).find((c) => c.id === params.id);
        if (!card) return result(`card ${params.id} disappeared from the board`);
        if (["merged", "failed", "blocked"].includes(card.status)) {
          return result(summarize(card) + (card.report ? `\nreport: ${card.report}` : ""));
        }
      }
      return result(`card ${params.id}: timed out waiting for a terminal status`);
    },
  });

  pi.registerTool({
    name: "board_requeue_card",
    label: "Requeue board card",
    description:
      "Put a blocked or failed card back to queued so it can be run again (its branch and work are kept). Merged cards cannot be requeued.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const { status, body } = await call(`/api/board/cards/${encodeURIComponent(params.id)}/requeue`, {
        method: "POST",
      });
      if (status !== 200) return result(`requeue refused (HTTP ${status}): ${body.error || ""}`);
      return result(`requeued ${body.card.id} (${body.card.status})`);
    },
  });

  pi.registerTool({
    name: "board_run_many",
    label: "Run board cards in parallel",
    description:
      "Start several independent cards at once (the scheduler runs them in parallel-dialogue worktrees) and wait until every one reaches a terminal status. Prefer this over board_run_card when cards do not depend on each other.",
    parameters: {
      type: "object",
      properties: { ids: { type: "array", items: { type: "string" } }, wait: { type: "boolean" } },
      required: ["ids"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      const ids = params.ids || [];
      if (!ids.length) return result("no card ids given");
      const lines = [];
      const pending = new Set();
      for (const id of ids) {
        const started = await call(`/api/board/cards/${encodeURIComponent(id)}/run`, { method: "POST" });
        if (started.status !== 202) {
          lines.push(`${id}: refused (HTTP ${started.status}): ${started.body.error || ""}`);
        } else {
          pending.add(id);
        }
      }
      if (params.wait === false) {
        return result(
          [...lines, ...[...pending].map((id) => `started ${id}`), "They run in parallel in the background; you will be woken via board updates as each finishes. End your turn now."].join("\n"),
        );
      }
      const deadline = Date.now() + runTimeoutMs();
      let failures = 0;
      const terminal = new Map();
      while (pending.size && Date.now() < deadline) {
        if (signal?.aborted) return result([...lines, ...terminal.values()].join("\n") || "aborted");
        await new Promise((resolve) => setTimeout(resolve, pollMs()));
        const { status, body } = await call("/api/board");
        if (status !== 200) {
          failures += 1;
          if (failures >= 5) return result([...lines, ...terminal.values(), `board unavailable: ${body.error || status}`].join("\n"));
          continue;
        }
        failures = 0;
        const byId = new Map((body.cards || []).map((c) => [c.id, c]));
        for (const id of [...pending]) {
          const card = byId.get(id);
          if (!card) {
            lines.push(`${id}: disappeared from board`);
            pending.delete(id);
          } else if (["merged", "failed", "blocked"].includes(card.status)) {
            terminal.set(id, summarize(card));
            pending.delete(id);
          }
        }
      }
      for (const id of pending) lines.push(`${id}: still ${"running"} after timeout`);
      return result([...lines, ...terminal.values()].join("\n") || "no results");
    },
  });

  pi.registerTool({
    name: "board_publish",
    label: "Publish a card",
    description:
      "Publish a merged card: mode push-main pushes main to the remote; mode pr pushes the card branch and opens a PR when gh is available.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        mode: { type: "string", enum: ["push-main", "pr"] },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const { status, body } = await call(`/api/board/cards/${encodeURIComponent(params.id)}/publish`, jsonInit({ mode: params.mode || "push-main" }));
      if (status !== 200) return result(`publish failed (HTTP ${status}): ${body.error || body.result?.error || ""}`);
      const r = body.result || {};
      return result(r.ok ? `published (${r.pushed})${r.pr ? ` PR: ${r.pr}` : ""}${r.note ? ` — ${r.note}` : ""}` : `publish failed: ${r.error || ""}`);
    },
  });

  pi.registerTool({
    name: "bot_add",
    label: "Add a bot",
    description:
      "Add a named bot bound to a folder path (the user never needs to know about git: if the folder has no repo, one is initialized with a safe first commit). Give it an identity: who it is and what it owns.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        path: { type: "string" },
        identity: { type: "string" },
      },
      required: ["name", "path"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const { status, body } = await call("/api/bots", jsonInit(params));
      if (status !== 201) return result(`add bot failed (HTTP ${status}): ${body.error || ""}`);
      return result(`bot ${body.bot.name} (${body.bot.id}) ready at ${body.bot.path}${body.bot.initialized ? " — git initialized" : ""}`);
    },
  });

  pi.registerTool({
    name: "bot_list",
    label: "List bots",
    description: "List registered bots with their paths and identities.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const { status, body } = await call("/api/bots");
      if (status !== 200) return result(`bots unavailable (HTTP ${status}): ${body.error || ""}`);
      const bots = body.bots || [];
      return result(
        bots.length
          ? bots.map((b) => `${b.id} ${b.name} @ ${b.path}${b.identity ? ` — ${b.identity}` : ""}`).join("\n")
          : "No bots yet. Add one with bot_add.",
      );
    },
  });

  pi.registerTool({
    name: "bot_send",
    label: "Message a bot",
    description: "Send a message to a bot by id or name and wait for its reply.",
    parameters: {
      type: "object",
      properties: {
        bot: { type: "string" },
        message: { type: "string" },
      },
      required: ["bot", "message"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const { status, body } = await call(`/api/bots/${encodeURIComponent(params.bot)}/send`, jsonInit({ message: params.message }));
      if (status !== 200) return result(`send failed (HTTP ${status}): ${body.error || ""}`);
      return result(body.reply || "(no reply)");
    },
  });

  pi.registerCommand("board", {
    description: "Show the board cards",
    handler: async (_args, ctx) => {
      const { body } = await call("/api/board");
      const cards = body.cards || [];
      ctx.ui.notify(cards.length ? cards.map(summarize).join("\n") : "The board is empty.", "info");
    },
  });
}
