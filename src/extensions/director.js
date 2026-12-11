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
      "Create a card for one worker: title, goal, the exact file scope it may touch, its tier (fast|standard|strong) and optional deps (already-created card ids).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        goal: { type: "string" },
        scope: { type: "array", items: { type: "string" } },
        tier: { type: "string", enum: ["fast", "standard", "strong"] },
        deps: { type: "array", items: { type: "string" } },
      },
      required: ["title", "goal", "scope"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const { status, body } = await call("/api/board/cards", jsonInit(params));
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
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      const started = await call(`/api/board/cards/${encodeURIComponent(params.id)}/run`, { method: "POST" });
      if (started.status !== 202) {
        return result(`run refused (HTTP ${started.status}): ${started.body.error || ""}`);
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

  pi.registerCommand("board", {
    description: "Show the board cards",
    handler: async (_args, ctx) => {
      const { body } = await call("/api/board");
      const cards = body.cards || [];
      ctx.ui.notify(cards.length ? cards.map(summarize).join("\n") : "The board is empty.", "info");
    },
  });
}
