// The UI is a projection: the server owns the conversation and pushes a
// snapshot after every change. Nothing here decides what a message means.

import { boardView, comboView, moveIndex, thinkingOptions, viewModel } from "./render.js";

const log = document.getElementById("log");
const input = document.getElementById("input");
const composer = document.getElementById("composer");
const statsEl = document.getElementById("stats");
const sendBtn = document.getElementById("send");
const queuePanel = document.getElementById("queue");
const queueList = document.getElementById("queue-list");
const queueChoice = document.getElementById("queue-choice");
let isWorking = false;
let pendingText = "";
const stopBtn = document.getElementById("stop");

const clearQueueBtn = document.getElementById("clear-queue");
const newSessionBtn = document.getElementById("new-session");
const conn = document.getElementById("conn");
const modelInput = document.getElementById("model-input");
const modelList = document.getElementById("model-list");
const thinkingSelect = document.getElementById("thinking-select");
const compactInput = document.getElementById("compact-threshold");
const settingsPanel = document.getElementById("settings");
const boardPanel = document.getElementById("board");
const boardToggle = document.getElementById("board-toggle");
const boardList = document.getElementById("board-list");
const settingsToggle = document.getElementById("settings-toggle");

let pinned = true;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function paintBlock(block) {
  if (block.kind === "text") return el("div", "text", block.text);
  if (block.kind === "steer") return el("div", "text steer", `↪ ${block.text}`);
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
  const prevTop = log.scrollTop;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  isWorking = view.status.id === "working";
  sendBtn.classList.toggle("loading", isWorking);
  statsEl.textContent = view.stats.label + (view.queued ? ` · ${view.queued} queued` : "");
  statsEl.dataset.over = String(view.stats.over);
  stopBtn.hidden = !isWorking;
  clearQueueBtn.hidden = !(view.queued > 0);
  queuePanel.hidden = !(view.queued > 0);
  queueList.replaceChildren();
  for (const item of view.queueItems) {
    const row = el("li", `queue-item ${item.kind === "steer" ? "steer" : "followup"}`);
    row.append(el("span", "queue-kind", item.kind === "steer" ? "steer" : "follow-up"), el("span", "queue-text", item.text));
    queueList.append(row);
  }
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
  else log.scrollTop = prevTop;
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
let lastSnapshot = null;
const onState = (event) => {
  lastSnapshot = JSON.parse(event.data);
  paint(viewModel(lastSnapshot));
};

// Live elapsed timers: repaint once a second while work is running so a
// stuck tool shows its age instead of looking frozen.
setInterval(() => {
  if (lastSnapshot && lastSnapshot.status === "working") paint(viewModel(lastSnapshot));
}, 1000);
source.addEventListener("snapshot", onState);
source.addEventListener("state", onState);

async function sendMessage(mode, presetText) {
  const text = (presetText ?? input.value).trim();
  if (!text) return;
  if (presetText === undefined) input.value = "";
  const response = await fetch(mode === "steer" ? "/api/steer" : "/api/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: text }),
  }).catch(() => null);
  if (!response || !response.ok) {
    input.value = text; // the server's own error notice arrives over SSE
  }
}

function askHowToSend(text) {
  pendingText = text;
  queueChoice.hidden = false;
  document.getElementById("choice-steer").focus();
}

function settleChoice(mode) {
  queueChoice.hidden = true;
  const text = pendingText;
  pendingText = "";
  if (mode) sendMessage(mode, text);
  else input.value = text;
  input.focus();
}

document.getElementById("choice-steer").addEventListener("click", () => settleChoice("steer"));
document.getElementById("choice-followup").addEventListener("click", () => settleChoice("prompt"));
document.getElementById("choice-cancel").addEventListener("click", () => settleChoice(null));
queueChoice.addEventListener("keydown", (event) => {
  if (event.key === "Escape") settleChoice(null);
});

composer.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  if (isWorking) {
    input.value = "";
    askHowToSend(text);
  } else {
    sendMessage("prompt");
  }
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) sendMessage("steer");
    else if (isWorking) {
      const text = input.value.trim();
      if (text) {
        input.value = "";
        askHowToSend(text);
      }
    } else sendMessage("prompt");
  }
});



stopBtn.addEventListener("click", () => fetch("/api/abort", { method: "POST" }));

newSessionBtn.addEventListener("click", async () => {
  if (!window.confirm("Start a new session? The current transcript stays in pi's session file.")) return;
  await fetch("/api/new-session", { method: "POST" }).catch(() => null);
  await loadOptions();
});

clearQueueBtn.addEventListener("click", async () => {
  const response = await fetch("/api/clear-queue", { method: "POST" }).catch(() => null);
  if (!response || !response.ok) return;
  const data = await response.json().catch(() => null);
  const restored = [...((data && data.cleared && data.cleared.steering) || []), ...((data && data.cleared && data.cleared.followUp) || [])];
  if (restored.length && !input.value.trim()) input.value = restored.join("\n");
  input.focus();
});

// ---- model and thinking pickers -------------------------------------------
// One field: typing searches, Enter or a click selects. The server owns the
// truth; the list is a pure view (comboView) and this code only paints it.

let modelData = { models: [], selection: null };
const combo = { editing: false, query: "", active: -1 };

const currentModel = () => (modelData.selection && modelData.selection.model) || null;
const modelLabel = (model) => `${model.name || model.id} · ${model.provider}`;

function currentLabel() {
  const model = currentModel();
  return model ? modelLabel(model) : "";
}

function comboItems() {
  return comboView(modelData.models, modelData.selection, combo.query, combo.active).items;
}

function paintCombo() {
  const view = comboView(modelData.models, modelData.selection, combo.query, combo.active);
  modelList.replaceChildren();
  const count = el("li", "combo-count", `${view.count} / ${view.total}`);
  count.setAttribute("aria-hidden", "true");
  modelList.append(count);
  view.items.forEach((item, index) => {
    const row = el(
      "li",
      `combo-item${item.active ? " active" : ""}${item.current ? " current" : ""}`,
      item.label,
    );
    row.id = `model-option-${index}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(item.current));
    row.addEventListener("mousedown", (event) => {
      event.preventDefault(); // keep focus, so blur does not close before the click
      chooseModel(item);
    });
    modelList.append(row);
  });
  modelList.hidden = false;
  modelInput.setAttribute("aria-expanded", "true");
  if (combo.active >= 0) modelInput.setAttribute("aria-activedescendant", `model-option-${combo.active}`);
  else modelInput.removeAttribute("aria-activedescendant");
  modelList.querySelector(".active")?.scrollIntoView({ block: "nearest" });
}

function openCombo() {
  combo.editing = true;
  combo.query = "";
  combo.active = Math.max(0, comboItems().findIndex((item) => item.current));
  modelInput.select();
  paintCombo();
}

function closeCombo({ restore = true } = {}) {
  combo.editing = false;
  combo.query = "";
  combo.active = -1;
  modelList.hidden = true;
  modelInput.setAttribute("aria-expanded", "false");
  modelInput.removeAttribute("aria-activedescendant");
  if (restore) modelInput.value = currentLabel();
}

async function chooseModel(item) {
  if (!item) return;
  closeCombo({ restore: false });
  await postJson("/api/model", { provider: item.provider, modelId: item.modelId });
  await loadOptions(); // the label and the thinking levels both depend on the model
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  return !!response && response.ok;
}

function fillSelect(select, items) {
  select.replaceChildren();
  for (const item of items) {
    const option = document.createElement("option");
    option.value = item.value;
    option.textContent = item.label;
    option.selected = item.selected;
    select.append(option);
  }
  select.disabled = items.length === 0;
}

async function loadOptions() {
  const response = await fetch("/api/options").catch(() => null);
  if (!response || !response.ok) {
    modelInput.disabled = true;
    thinkingSelect.disabled = true;
    return;
  }
  const data = await response.json();
  modelData = { models: data.models || [], selection: data.selection || null };
  if (!combo.editing) {
    modelInput.value = currentLabel();
    modelList.hidden = true;
  }
  fillSelect(thinkingSelect, thinkingOptions(data.levels, data.selection));
  if (document.activeElement !== compactInput) {
    compactInput.value = data.compactionThresholdTokens ?? "";
  }
}

settingsToggle.addEventListener("click", () => {
  settingsPanel.hidden = !settingsPanel.hidden;
  settingsToggle.setAttribute("aria-expanded", String(!settingsPanel.hidden));
  if (!settingsPanel.hidden) compactInput.focus();
});

compactInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    compactInput.blur(); // blur fires change, which saves
  }
});

compactInput.addEventListener("change", async () => {
  const raw = compactInput.value.trim();
  const value = raw === "" ? null : Number(raw);
  if (value !== null && (!Number.isFinite(value) || value <= 0)) {
    await loadOptions();
    return;
  }
  await postJson("/api/compaction-threshold", { thresholdTokens: value });
});

modelInput.addEventListener("focus", openCombo);
modelInput.addEventListener("input", () => {
  combo.editing = true; // typing is editing, even if a focus event never fired
  combo.query = modelInput.value;
  combo.active = 0;
  paintCombo();
});
modelInput.addEventListener("blur", () => closeCombo());
modelInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeCombo();
    modelInput.blur();
    return;
  }
  if (!combo.editing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const length = comboView(modelData.models, modelData.selection, combo.query, -1).count;
    combo.active = moveIndex(combo.active, event.key === "ArrowDown" ? 1 : -1, length);
    paintCombo();
  } else if (event.key === "Enter") {
    event.preventDefault(); // never submit the message form from this field
    chooseModel(comboItems()[combo.active]);
  }
});

thinkingSelect.addEventListener("change", async () => {
  if (!(await postJson("/api/thinking", { level: thinkingSelect.value }))) await loadOptions();
});

// ---- board -----------------------------------------------------------------
async function loadBoard() {
  const response = await fetch("/api/board").catch(() => null);
  if (!response || !response.ok) return;
  const data = await response.json().catch(() => null);
  const rows = boardView(data && data.cards);
  boardList.replaceChildren();
  for (const card of rows) {
    const row = el("li", `card ${card.status}`);
    const head = el("div", "card-head");
    head.append(
      el("span", "card-id", card.id),
      el("span", "card-title", card.title),
      el("span", `chip tier-${card.tier}`, card.tier),
      el("span", `chip status-${card.status}`, card.status),
    );
    row.append(head, el("div", "card-scope", card.scopeLabel));
    if (card.branch) row.append(el("div", "card-branch", card.branch));
    if (card.failReason) row.append(el("div", "card-fail", card.failReason));
    if (card.runnable) {
      const run = el("button", null, "run");
      run.type = "button";
      run.addEventListener("click", async () => {
        run.disabled = true;
        await fetch(`/api/board/cards/${card.id}/run`, { method: "POST" }).catch(() => null);
        await loadBoard();
      });
      row.append(run);
    }
    boardList.append(row);
  }
  if (!rows.length) boardList.append(el("li", "card-empty", "no cards yet"));
  await loadDirectorLog();
}

async function loadDirectorLog() {
  const response = await fetch("/api/director/state").catch(() => null);
  if (!response || !response.ok) return;
  const data = await response.json().catch(() => null);
  const logEl = document.getElementById("director-log");
  logEl.replaceChildren();
  for (const message of (data && data.messages) || []) {
    const text = (message.blocks || [])
      .filter((b) => b.kind === "text")
      .map((b) => b.text)
      .join("");
    if (text) logEl.append(el("div", `director-msg ${message.role}`, text));
  }
}

document.getElementById("director-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.getElementById("director-input");
  const message = input.value.trim();
  if (!message) return;
  input.value = "";
  await fetch("/api/director/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message }),
  }).catch(() => null);
  await loadDirectorLog();
});

boardToggle.addEventListener("click", async () => {
  boardPanel.hidden = !boardPanel.hidden;
  boardToggle.setAttribute("aria-expanded", String(!boardPanel.hidden));
  if (!boardPanel.hidden) await loadBoard();
});

document.getElementById("board-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const title = document.getElementById("card-title").value.trim();
  const goal = document.getElementById("card-goal").value.trim();
  const scope = document
    .getElementById("card-scope")
    .value.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const tier = document.getElementById("card-tier").value;
  const response = await fetch("/api/board/cards", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, goal, scope, tier }),
  }).catch(() => null);
  if (response && response.ok) {
    event.target.reset();
    await loadBoard();
  }
});

setInterval(() => {
  if (!boardPanel.hidden) loadBoard();
}, 3000);

loadOptions();
