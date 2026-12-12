// Director tools: pi extension giving the director session access to the
// board through the same HTTP doors the UI uses. The board stays the single
// source of truth; this file only translates tool calls into HTTP calls.
import fs from "node:fs";

const baseUrl =
  process.env.CENACLE_HTTP ||
  process.env.PIDESK_MINI_HTTP ||
  `http://127.0.0.1:${process.env.CENACLE_PORT || process.env.PIDESK_MINI_PORT || 5190}`;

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
  // Voice mode: when the browser has flipped the shared flag file on, this
  // director's replies are being read aloud to a person who may be driving.
  // Append spoken-style instructions to the system prompt for this turn —
  // dynamically, so toggling voice needs no engine restart.
  const VOICE_FA =
    "\n\nحالت صوتی فعال است: پاسخ تو با صدای بلند برای کاربر خوانده می‌شود و کاربر با صدا حرف می‌زند (احتمالاً دستش بند است، مثلاً پشت فرمان). پس خیلی کوتاه جواب بده: حداکثر ۱ تا ۲ جمله‌ی کوتاه و روان، بدون مارک‌داون، بدون لیست و جدول و کد و ایموجی. اگر سؤال داری فقط یک سؤال بپرس. اعداد و تاریخ‌ها را طوری بنویس که خواندنشان طبیعی باشد.";
  const VOICE_EN =
    "\n\nVoice mode is on: your reply will be read aloud and the user is speaking (probably hands-free, e.g. driving). Reply very briefly: at most 1-2 short plain sentences, no markdown, no lists, tables, code, or emoji. Ask at most one question. Write numbers and dates the way they sound.";
  if (typeof pi.on === "function") {
    pi.on("before_agent_start", async (event) => {
      try {
        const file = process.env.CENACLE_VOICE_FILE || process.env.PIDESK_MINI_VOICE_FILE || "";
        if (!file) return;
        const mode = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!mode?.on || typeof event?.systemPrompt !== "string") return;
        return { systemPrompt: `${event.systemPrompt}${mode.lang === "en" ? VOICE_EN : VOICE_FA}` };
      } catch {
        return; // missing/corrupt flag file: voice off, never break the turn
      }
    });
  }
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
      const botId = process.env.CENACLE_BOT_ID || process.env.PIDESK_MINI_BOT_ID;
      if (!payload.botId && botId) payload.botId = botId;
      const { status, body } = await call("/api/board/cards", jsonInit(payload));
      if (status !== 201) return result(`create failed (HTTP ${status}): ${body.error || ""}`);
      return result(`created ${body.card.id} (${body.card.status}): ${body.card.title}`);
    },
  });

  // The run endpoints report the card's real disposition. A queued card
  // is normally just waiting (deps/scope/memory) — never dress that up as
  // "started", or the director goes polling a board that will not change.
  const runLine = (id, body) => {
    const state = body?.state || "started";
    const why = body?.reason ? ` — ${body.reason}` : "";
    if (state === "running" || state === "started" || state === "ready") return `started ${id} — running in the background`;
    if (state === "waiting-deps") return `${id} queued${why}; will auto-start when its dependencies merge`;
    if (state === "waiting-scope") return `${id} queued${why}; will auto-start when the scope frees`;
    if (state === "waiting-memory") return `${id} queued${why}; will auto-start when memory allows`;
    if (state === "terminal") return `${id} already ${body?.status || "finished"} — nothing to start`;
    return `${id}: ${state}${why}`;
  };
  const RUN_FOOTER =
    "You will be woken via a board update when it finishes. Do NOT poll board_list_cards to watch it — a queued card is waiting on deps/scope/memory, not broken; audit_search explains any card. End your turn now.";

  pi.registerTool({
    name: "board_run_card",
    label: "Run board card",
    description:
      "Start one queued card in the background (worker + merge) and return immediately with its real disposition: running, or queued (waiting on deps/scope/memory, with the reason), or refused when it can never start (e.g. a dependency is blocked/failed). Cards also auto-start as soon as their deps are merged and their scope is free, so this is an explicit/idempotent trigger, not a requirement. You will be woken via a board update when it finishes — never poll to watch it.",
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
      return result(`${runLine(params.id, started.body)}. ${RUN_FOOTER}`);
    },
  });

  pi.registerTool({
    name: "board_run_many",
    label: "Run board cards in parallel",
    description:
      "Start several independent cards at once in the background (the scheduler runs them in parallel worktrees) and return immediately, with each card's real disposition (running / queued waiting-on-deps|scope|memory / refused with reason). You will be woken via board updates as each finishes — never poll to watch them. Prefer this over board_run_card when cards do not depend on each other.",
    parameters: {
      type: "object",
      properties: { ids: { type: "array", items: { type: "string" } } },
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
          pending.add(runLine(id, started.body));
        }
      }
      return result([...lines, ...pending, RUN_FOOTER].join("\n"));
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
      "Add a named bot bound to a folder path (the user never needs to know about git: if the folder has no repo, one is initialized with a safe first commit). Give it an identity: who it is and what it owns. For a SECTION BOT (user may say section bot / سکشن بات: a subfolder of a monorepo such as abcezam/src/lms), pass the section folder itself and name it <parent>/<section> (abcezam/lms): the harness records the repo root, spawns no nested repo, confines its cards to the folder, and tells the bot its scopes are repo-relative.",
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
      const format = (b) => `${b.id} ${b.name} @ ${b.path}${b.identity ? ` — ${b.identity}` : ""}`;
      const lines = [
        ...(body.general ? [format(body.general)] : []),
        ...(body.bots || []).map(format),
      ];
      return result(lines.length ? lines.join("\n") : "No bots yet. Add one with bot_add.");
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

  // The audit trail: everything the harness did, newest first. This is how
  // a director (or a bot) re-inspects its own past actions after a restart
  // or a compact, instead of guessing from the visible chat.
  const auditQuery = (params = {}) => {
    const sp = new URLSearchParams();
    const limit = Math.min(200, Math.max(1, Math.floor(Number(params.limit)) || 50));
    sp.set("limit", String(limit));
    for (const key of ["actor", "type", "cardId", "botId", "q", "since"]) {
      if (params[key] != null && String(params[key])) sp.set(key, String(params[key]));
    }
    return sp.toString();
  };
  const auditLine = (e) => {
    const when = e.ts ? new Date(e.ts).toISOString().slice(11, 19) : "??:??:??";
    const bits = [e.cardId, e.botId, e.botName, e.to ? `${e.from || "?"}->${e.to}` : null, e.status, e.reason, e.title, e.preview, e.message, e.error]
      .filter((v) => v != null && String(v))
      .map((v) => String(v).replace(/\s+/g, " ").slice(0, 80));
    return `${when} ${e.actor || "?"} ${e.type}${bits.length ? ` — ${bits.join(" · ")}` : ""}`.slice(0, 240);
  };
  const auditFetch = async (params) => {
    const { status, body } = await call(`/api/audit?${auditQuery(params)}`);
    if (status !== 200) return `audit unavailable (HTTP ${status}): ${body.error || ""}`;
    const events = body.events || [];
    if (!events.length) return "No audit events match.";
    const lines = events.slice(0, 100).map(auditLine);
    if (body.scannedTruncated) lines.push("…(older events exist beyond the read window; narrow the filters)");
    return lines.join("\n");
  };

  pi.registerTool({
    name: "audit_recent",
    label: "Recent audit events",
    description:
      "Show the newest harness audit events (card lifecycle, scheduler decisions, worker/red-team/merge outcomes, chat prompts, bot messages, wakes). Use to re-inspect what happened earlier — after a restart or compact — instead of guessing. Newest first, at most `limit` lines (default 50, max 200).",
    parameters: {
      type: "object",
      properties: { limit: { type: "number" } },
      additionalProperties: false,
    },
    async execute(_toolCallId, params = {}) {
      return result(await auditFetch(params));
    },
  });

  pi.registerTool({
    name: "audit_search",
    label: "Search audit events",
    description:
      "Search the harness audit trail with filters: q (case-insensitive text), actor (board|scheduler|runner|redteam|general|bot|system), type, cardId, botId, since (ISO date or epoch ms), limit (default 50, max 200). Newest first.",
    parameters: {
      type: "object",
      properties: {
        q: { type: "string" },
        actor: { type: "string" },
        type: { type: "string" },
        cardId: { type: "string" },
        botId: { type: "string" },
        since: { type: "string" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params = {}) {
      return result(await auditFetch(params));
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
