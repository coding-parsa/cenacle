// The UI is a projection: the server owns the conversation and pushes a
// snapshot after every change. Nothing here decides what a message means.

import { modelChoices, modelOptions, thinkingOptions, viewModel } from "./render.js";

const log = document.getElementById("log");
const input = document.getElementById("input");
const composer = document.getElementById("composer");
const statusEl = document.getElementById("status");
const stopBtn = document.getElementById("stop");
const conn = document.getElementById("conn");
const modelSelect = document.getElementById("model-select");
const thinkingSelect = document.getElementById("thinking-select");
const modelFilter = document.getElementById("model-filter");
const modelCount = document.getElementById("model-count");

let pinned = true;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function paintBlock(block) {
  if (block.kind === "text") return el("div", "text", block.text);
  if (block.kind === "thinking") {
    const details = el("details", "thinking");
    details.append(el("summary", null, block.label), el("div", "thinking-body", block.text));
    return details;
  }
  if (block.kind === "tool") {
    const details = el("details", `tool ${block.status}`);
    details.open = block.open;
    const head = el("summary", "tool-head");
    head.append(
      el("span", "tool-name", block.name),
      el("span", "tool-summary", block.summary),
      el("span", "tool-status", block.statusLabel),
    );
    details.append(head);
    if (block.output) details.append(el("pre", "tool-output", block.output));
    return details;
  }
  if (block.kind === "notice") return el("div", `notice ${block.level}`, block.text);
  return null;
}

function paint(view) {
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  statusEl.textContent = view.status.label + (view.queued ? ` · ${view.queued} queued` : "");
  statusEl.dataset.tone = view.status.tone;
  stopBtn.hidden = view.status.id !== "working";
  log.replaceChildren();
  for (const message of view.messages) {
    const row = el("article", `message ${message.role}`);
    row.dataset.id = message.id;
    for (const block of message.blocks) {
      const node = paintBlock(block);
      if (node) row.append(node);
    }
    log.append(row);
  }
  if (pinned || nearBottom) log.scrollTop = log.scrollHeight;
}

log.addEventListener("scroll", () => {
  pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
});

const source = new EventSource("/api/events");
source.addEventListener("open", () => {
  conn.dataset.on = "1";
});
source.addEventListener("error", () => {
  conn.dataset.on = "0";
});
const onState = (event) => paint(viewModel(JSON.parse(event.data)));
source.addEventListener("snapshot", onState);
source.addEventListener("state", onState);

composer.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  const response = await fetch("/api/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: text }),
  }).catch(() => null);
  if (!response || !response.ok) {
    input.value = text; // the server's own error notice arrives over SSE
  }
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    composer.requestSubmit();
  }
});

stopBtn.addEventListener("click", () => fetch("/api/abort", { method: "POST" }));

// Model and thinking pickers: the server owns the truth, we only project it.
function fillSelect(select, items) {
  select.replaceChildren();
  for (const item of items) {
    const option = document.createElement("option");
    option.value = item.value;
    option.textContent = item.label;
    option.title = item.label;
    option.selected = item.selected;
    if (item.provider) option.dataset.provider = item.provider;
    if (item.modelId) option.dataset.modelId = item.modelId;
    select.append(option);
  }
  select.disabled = items.length === 0;
}

async function loadOptions() {
  const response = await fetch("/api/options").catch(() => null);
  if (!response || !response.ok) {
    modelSelect.disabled = true;
    thinkingSelect.disabled = true;
    return;
  }
  const data = await response.json();
  modelData = { models: data.models || [], selection: data.selection || null };
  paintModels();
  fillSelect(thinkingSelect, thinkingOptions(data.levels, data.selection));
}

let modelData = { models: [], selection: null };

function paintModels() {
  const choices = modelChoices(modelData.models, modelData.selection, modelFilter.value);
  fillSelect(modelSelect, modelOptions(choices, modelData.selection));
  modelCount.textContent = `${choices.length}/${modelData.models.length}`;
}

modelFilter.addEventListener("input", paintModels);

async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  return !!response && response.ok;
}

modelSelect.addEventListener("change", async () => {
  const option = modelSelect.selectedOptions[0];
  if (!option) return;
  await postJson("/api/model", { provider: option.dataset.provider, modelId: option.dataset.modelId });
  await loadOptions(); // thinking levels depend on the model
});

thinkingSelect.addEventListener("change", async () => {
  if (!(await postJson("/api/thinking", { level: thinkingSelect.value }))) await loadOptions();
});

loadOptions();
