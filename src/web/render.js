// Pure view models: snapshot in, plain objects out. app.js turns them into DOM
// nodes with textContent, so nothing here can inject markup.

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function inlineMd(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function mdBlock(text) {
  const lines = text.split("\n");
  const out = [];
  let paragraph = [];
  let list = null;
  const flushParagraph = () => {
    if (paragraph.length) out.push(`<p>${inlineMd(escapeHtml(paragraph.join("\n"))).replaceAll("\n", "<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list) out.push(`<ul>${list.join("")}</ul>`);
    list = null;
  };
  for (const line of lines) {
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    const item = line.match(/^\s*[-*]\s+(.*)$/);
    if (heading) {
      flushParagraph();
      flushList();
      out.push(`<h${heading[1].length}>${inlineMd(escapeHtml(heading[2]))}</h${heading[1].length}>`);
    } else if (item) {
      flushParagraph();
      (list ??= []).push(`<li>${inlineMd(escapeHtml(item[1]))}</li>`);
    } else if (!line.trim()) {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushList();
  return out.join("\n");
}

/** Markdown to sanitized HTML: escape first, then transform our own tokens only. */
export function mdHtml(text) {
  const segments = String(text ?? "").split(/```[a-zA-Z0-9_-]*\n?/);
  return segments
    .map((segment, index) =>
      index % 2 === 1
        ? `<pre><code>${escapeHtml(segment.replace(/\n$/, ""))}</code></pre>`
        : mdBlock(segment),
    )
    .filter(Boolean)
    .join("\n");
}

export function fmtTokens(n) {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

/** Header stats: live context size, window fill, session cost; over = past the compact tripwire. */
export function statsView(stats, thresholdTokens) {
  if (!stats) return { label: "", over: false };
  const parts = [`${fmtTokens(stats.contextTokens)}/${fmtTokens(stats.contextWindow)}`];
  if (stats.percent != null) parts.push(`${Math.round(stats.percent)}%`);
  parts.push(`$${Number(stats.cost || 0).toFixed(2)}`);
  return {
    label: parts.join(" · "),
    over:
      stats.contextTokens != null &&
      thresholdTokens != null &&
      stats.contextTokens > thresholdTokens,
  };
}

export function fmtElapsed(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
}

export function statusView(status) {
  const label = status === "working" ? "working…" : status;
  return { id: status, label, tone: status };
}

/** Harness-internal director tools: their rows are traffic between the
 *  director and the board/bots, not conversation — clean chat hides them
 *  (failed ones stay visible; see style.css). */
export function isInternalTool(name) {
  return /^(board_|bot_|docs_|self_|audit_)/.test(String(name || ""));
}

/** Board-watcher wakes arrive as synthetic user messages ("[board update]
 *  … t1 … is now merged"). They are director↔board traffic, not things the
 *  human said — clean chat hides them; the details toggle reveals them. */
export function isBoardWakeText(text) {
  const t = String(text ?? "");
  return t.startsWith("[board update]") && /\bis now (merged|failed|blocked)\b/.test(t);
}

/** One line that says what a tool call actually did. */
export function toolSummary(name, args = {}) {
  const value = args && typeof args === "object" ? args : {};
  if (name === "bash" && typeof value.command === "string") return value.command.split("\n")[0].slice(0, 120);
  if (typeof value.path === "string") return value.path;
  const json = JSON.stringify(value);
  return json === "{}" ? "" : json.slice(0, 120);
}

export function blockView(block, now = Date.now(), role = null) {
  if (block.kind === "text") {
    const view = { kind: "text", text: block.text, done: !!block.done };
    if (role === "assistant") view.html = mdHtml(block.text);
    return view;
  }
  if (block.kind === "steer") return { kind: "steer", text: block.text };
  if (block.kind === "retry") {
    const text = String(block.text || "");
    return { kind: "retry", text: text.length > 120 ? `${text.slice(0, 120)}…` : text };
  }
  if (block.kind === "thinking") {
    return { kind: "thinking", text: block.text, label: block.done ? "thinking" : "thinking…" };
  }
  if (block.kind === "tool") {
    const ms = block.durationMs == null ? "" : ` · ${block.durationMs}ms`;
    const elapsed = block.startedAt ? ` ${fmtElapsed(now - block.startedAt)}` : "";
    const statusLabel =
      block.status === "running"
        ? `running…${elapsed}`
        : block.status === "error"
          ? `failed${ms}`
          : `ok${ms}`;
    return {
      kind: "tool",
      name: block.name,
      internal: isInternalTool(block.name),
      summary: toolSummary(block.name, block.args),
      status: block.status,
      statusLabel,
      output: block.output || "",
      open: block.status === "error",
    };
  }
  if (block.kind === "notice") return { kind: "notice", level: block.level || "info", text: block.text };
  return { kind: "unknown" };
}

export function messageView(message, now = Date.now()) {
  const blocks = message.blocks || [];
  return {
    id: message.id,
    role: message.role,
    syntheticWake:
      message.role === "user" &&
      blocks.length === 1 &&
      blocks[0].kind === "text" &&
      isBoardWakeText(blocks[0].text),
    blocks: blocks.map((block) => blockView(block, now, message.role)),
  };
}

/** Case-insensitive search over provider/id/name. */
export function filterModels(models = [], query = "") {
  const q = String(query).trim().toLowerCase();
  if (!q) return models;
  return (models || []).filter((model) =>
    `${model.provider}/${model.id} ${model.name || ""}`.toLowerCase().includes(q),
  );
}

/** The filtered list, but the current model never disappears from the picker. */
export function modelChoices(models = [], selection = null, query = "") {
  const filtered = filterModels(models, query);
  const current = selection && selection.model;
  if (current && !filtered.some((m) => m.provider === current.provider && m.id === current.id)) {
    const selected = (models || []).find((m) => m.provider === current.provider && m.id === current.id);
    if (selected) filtered.unshift(selected);
  }
  return filtered;
}

/** Keyboard movement over a list; wraps, and answers -1 for an empty list. */
export function moveIndex(index, delta, length) {
  if (length <= 0) return -1;
  return (index + delta + length) % length;
}

/** The searchable model combobox: filtered rows with count, active and current marks. */
export function comboView(models = [], selection = null, query = "", activeIndex = -1) {
  const choices = modelChoices(models, selection, query);
  return {
    count: choices.length,
    total: (models || []).length,
    items: choices.map((model, index) => ({
      label: `${model.name || model.id} · ${model.provider}`,
      provider: model.provider,
      modelId: model.id,
      active: index === activeIndex,
      current:
        !!selection &&
        !!selection.model &&
        selection.model.provider === model.provider &&
        selection.model.id === model.id,
    })),
  };
}

/** Options for the thinking picker, with the current level marked. */
export function thinkingOptions(levels = [], selection = null) {
  const current = selection ? selection.thinkingLevel : null;
  return (levels || []).map((level) => ({ value: level, label: level, selected: level === current }));
}

/** The queued messages pi is holding, steering first (it lands sooner). */
export function queueView(queue) {
  const steering = (queue && queue.steering) || [];
  const followUp = (queue && queue.followUp) || [];
  return [
    ...steering.map((text) => ({ kind: "steer", text })),
    ...followUp.map((text) => ({ kind: "followUp", text })),
  ];
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "12 turns · 34 tools" from a card's activity summary; "" until the worker finishes a turn. */
export function activityLabel(activity) {
  if (!activity || typeof activity !== "object") return "";
  const turns = Number.isFinite(activity.turns) && activity.turns > 0 ? Math.floor(activity.turns) : 0;
  if (!turns) return "";
  const tools = Number.isFinite(activity.tools) && activity.tools > 0 ? Math.floor(activity.tools) : 0;
  return tools ? `${plural(turns, "turn")} · ${plural(tools, "tool")}` : plural(turns, "turn");
}

/** The exact models that ran on a card, in order, comma-separated; "" until one is recorded. */
export function modelsLabel(models) {
  if (!Array.isArray(models)) return "";
  return models
    .map((m) => (typeof m === "string" ? m.trim() : ""))
    .filter(Boolean)
    .join(", ");
}

const ACTIVE_STATUSES = new Set(["queued", "running", "review"]);

/** Split rows for the board: active cards stay in permanent view; finished ones collapse into history. */
export function partitionCards(rows = []) {
  const active = [];
  const history = [];
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue; // junk rows never break the board
    (ACTIVE_STATUSES.has(row.status) ? active : history).push(row);
  }
  return { active, history };
}

/** Board cards as rows: runnable = queued (the runner refuses anything else). */
export function boardView(cards = []) {
  return (cards || []).map((card) => ({
    id: card.id,
    title: card.title,
    type: card.type || "task",
    tier: card.tier,
    status: card.status,
    scopeLabel: (card.scope || []).join(", "),
    branch: card.branch || "",
    botId: card.botId || "",
    failReason: card.failReason || "",
    usageLabel: card.usage ? `${fmtTokens(card.usage.total)} tok · $${Number(card.usage.cost || 0).toFixed(2)}` : "",
    activityLabel: activityLabel(card.activity),
    hasActivity: !!card.activity && typeof card.activity === "object",
    modelsLabel: modelsLabel(card.models),
    runnable: card.status === "queued",
    requeueable: card.status === "blocked" || card.status === "failed",
  }));
}

export function viewModel(snapshot, now = Date.now()) {
  const queue = snapshot.queue || {};
  return {
    status: statusView(snapshot.status || "idle"),
    messages: (snapshot.messages || []).map((message) => messageView(message, now)),
    queued: (queue.steering || []).length + (queue.followUp || []).length,
    queueItems: queueView(queue),
    stats: statsView(snapshot.stats || null, snapshot.compactionThresholdTokens ?? null),
  };
}
