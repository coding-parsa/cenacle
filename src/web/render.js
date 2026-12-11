// Pure view models: snapshot in, plain objects out. app.js turns them into DOM
// nodes with textContent, so nothing here can inject markup.

export function statusView(status) {
  const label = status === "working" ? "working…" : status;
  return { id: status, label, tone: status };
}

/** One line that says what a tool call actually did. */
export function toolSummary(name, args = {}) {
  const value = args && typeof args === "object" ? args : {};
  if (name === "bash" && typeof value.command === "string") return value.command.split("\n")[0].slice(0, 120);
  if (typeof value.path === "string") return value.path;
  const json = JSON.stringify(value);
  return json === "{}" ? "" : json.slice(0, 120);
}

export function blockView(block) {
  if (block.kind === "text") return { kind: "text", text: block.text, done: !!block.done };
  if (block.kind === "thinking") {
    return { kind: "thinking", text: block.text, label: block.done ? "thinking" : "thinking…" };
  }
  if (block.kind === "tool") {
    const ms = block.durationMs == null ? "" : ` · ${block.durationMs}ms`;
    const statusLabel =
      block.status === "running" ? "running…" : block.status === "error" ? `failed${ms}` : `ok${ms}`;
    return {
      kind: "tool",
      name: block.name,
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

export function messageView(message) {
  return {
    id: message.id,
    role: message.role,
    blocks: (message.blocks || []).map(blockView),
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

/** Provider-qualified options for the model picker, with the current one marked. */
export function modelOptions(models = [], selection = null) {
  const current = selection && selection.model ? `${selection.model.provider}/${selection.model.id}` : "";
  return (models || []).map((model) => ({
    value: `${model.provider}/${model.id}`,
    label: `${model.name || model.id} · ${model.provider}`,
    provider: model.provider,
    modelId: model.id,
    selected: `${model.provider}/${model.id}` === current,
  }));
}

/** Options for the thinking picker, with the current level marked. */
export function thinkingOptions(levels = [], selection = null) {
  const current = selection ? selection.thinkingLevel : null;
  return (levels || []).map((level) => ({ value: level, label: level, selected: level === current }));
}

export function viewModel(snapshot) {
  const queue = snapshot.queue || {};
  return {
    status: statusView(snapshot.status || "idle"),
    messages: (snapshot.messages || []).map(messageView),
    queued: (queue.steering || []).length + (queue.followUp || []).length,
  };
}
