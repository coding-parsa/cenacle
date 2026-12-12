// The UI is a projection: the server owns the conversation and pushes a
// snapshot after every change. Nothing here decides what a message means.

import { boardView, comboView, messageView, moveIndex, partitionCards, thinkingOptions, viewModel } from "./render.js";
import {
  ChunkSpeaker,
  MessageNavigator,
  SentenceStreamer,
  VoiceChatSession,
  VoiceSession,
  collectSpeakable,
  downsampleFloat,
  floatPcmToWav,
  splitForSpeech,
  stripForSpeech,
} from "./voice.js";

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
const boardList = document.getElementById("board-list");
const sessionList = document.getElementById("session-list");
const boardToggle = document.getElementById("board-toggle");
const boardBadge = document.getElementById("board-badge");
const boardCloseBtn = document.getElementById("board-close");
const boardScrim = document.getElementById("board-scrim");
let currentSessionFile = null;
const settingsToggle = document.getElementById("settings-toggle");

let pinned = true;

// Calm chat: board wakes and internal director tool rows are hidden by
// default (the traffic is machine-to-machine; the audit log keeps it all).
// The header "details" toggle reveals them; the choice persists. Default
// OFF — a stored value only ever turns it ON when the user asked.
const detailsToggle = document.getElementById("details-toggle");
const CHAT_DETAILS_KEY = "cenacle:chatDetails";
function storedChatDetails() {
  try {
    return localStorage.getItem(CHAT_DETAILS_KEY) === "1";
  } catch {
    return false;
  }
}
function applyChatDetails(on) {
  document.body.classList.toggle("show-details", on);
  detailsToggle?.setAttribute("aria-pressed", String(on));
}
applyChatDetails(storedChatDetails());
detailsToggle?.addEventListener("click", () => {
  const on = !document.body.classList.contains("show-details");
  applyChatDetails(on);
  try {
    localStorage.setItem(CHAT_DETAILS_KEY, on ? "1" : "0");
  } catch {}
});

// Audit drawer (sidebar, closed by default): on demand only, newest first.
const auditShowBtn = document.getElementById("audit-show");
const auditList = document.getElementById("audit-list");
const auditNote = document.getElementById("audit-note");
function auditLine(event) {
  const when = event.ts ? new Date(event.ts).toLocaleTimeString([], { hour12: false }) : "";
  const bits = [event.cardId, event.botId, event.to ? `${event.from || "?"}->${event.to}` : null, event.status, event.reason, event.title, event.preview, event.message, event.error]
    .filter((v) => v != null && String(v))
    .map((v) => String(v).replace(/\s+/g, " ").slice(0, 80));
  return `${when} ${event.actor || "?"} ${event.type}${bits.length ? ` — ${bits.join(" · ")}` : ""}`;
}
auditShowBtn?.addEventListener("click", async () => {
  if (!auditList) return;
  auditShowBtn.disabled = true;
  try {
    const response = await fetch("/api/audit?limit=50");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    auditList.replaceChildren();
    for (const event of data.events || []) {
      const li = el("li", null, auditLine(event));
      li.title = JSON.stringify(event);
      auditList.append(li);
    }
    if (auditNote) {
      auditNote.hidden = !(data.events || []).length;
      auditNote.textContent = (data.events || []).length ? "" : "No audit events recorded yet.";
    }
  } catch (err) {
    if (auditNote) {
      auditNote.hidden = false;
      auditNote.textContent = `audit unavailable: ${err.message}`;
    }
  } finally {
    auditShowBtn.disabled = false;
  }
});

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function paintBlock(block) {
  if (block.kind === "text") {
    if (block.html) {
      const node = el("div", "text markdown");
      node.innerHTML = block.html; // mdHtml output only: escaped first, our tags after
      return node;
    }
    return el("div", "text", block.text);
  }
  if (block.kind === "steer") return el("div", "text steer", `↪ ${block.text}`);
  if (block.kind === "retry") return el("div", "text retry", `↻ retry: ${block.text}`);
  if (block.kind === "thinking") {
    const details = el("details", "thinking");
    details.append(el("summary", null, block.label), el("div", "thinking-body", block.text));
    return details;
  }
  if (block.kind === "tool") {
    const details = el("details", `tool ${block.status}${block.internal ? " internal" : ""}`);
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
    const row = el("article", `message ${message.role}${message.syntheticWake ? " wake" : ""}`);
    row.dataset.id = message.id;
    for (const block of message.blocks) {
      const node = paintBlock(block);
      if (node) row.append(node);
    }
    log.append(row);
  }
  if (pinned || nearBottom) log.scrollTop = log.scrollHeight;
  else log.scrollTop = prevTop;
  // Voice: a finished turn's reply is read aloud exactly once. The first
  // paint with voice on only primes (marks history as already spoken) —
  // auto-restored voice must never read the whole transcript aloud.
  if (voiceEnabled && voiceKind !== "chat" && !mainSpokenPrimed) {
    collectSpeakable(view.messages, spokenKeysMain);
    mainSpokenPrimed = true;
  }
  if (voiceEnabled && voiceKind === "chat") feedChatStreamer(view);
  const settledNow = prevWorking && !isWorking;
  prevWorking = isWorking;
  if (settledNow) {
    if (voiceKind === "chat") settleChatStreamer();
    else maybeSpeakMain(view);
  }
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
  const sf = lastSnapshot.selection?.sessionFile || null;
  const sessionChanged = Boolean(sf && prevSessionFile && sf !== prevSessionFile);
  currentSessionFile = sf || currentSessionFile;
  prevSessionFile = sf || prevSessionFile;
  paint(viewModel(lastSnapshot));
  if (sessionChanged) {
    spokenKeysMain.clear();
    navMain = new MessageNavigator();
    mainSpokenPrimed = false;
    chatPrimedMain = false;
    if (voiceEnabled) {
      if (voiceKind === "chat") primeChatStreamer();
      else primeMainSpoken(); // never read a switched session's history aloud
    }
  }
};

// Live elapsed timers: repaint once a second while work is running so a
// stuck tool shows its age instead of looking frozen.
setInterval(() => {
  if (lastSnapshot && lastSnapshot.status === "working") paint(viewModel(lastSnapshot));
}, 1000);
source.addEventListener("snapshot", onState);
source.addEventListener("state", onState);

async function sendMessage(mode, presetText, { source } = {}) {
  const text = (presetText ?? input.value).trim();
  if (!text) return;
  if (presetText === undefined) input.value = "";
  const response = await fetch(mode === "steer" ? "/api/steer" : "/api/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(source ? { message: text, source } : { message: text }),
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
  if (event.key === "Escape") {
    settleChoice(null);
    event.stopPropagation(); // the drawer behind must not also close
  }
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

// The header's "new" button compacts in place (like the bot view's): the
// conversation continues summarized — it never starts over from zero anymore.
newSessionBtn.addEventListener("click", async () => {
  if (!window.confirm("Compact this conversation? It will be summarized in place and continue — not started from zero.")) return;
  newSessionBtn.disabled = true;
  try {
    await fetch("/api/compact", { method: "POST" }).catch(() => null);
    // the compacted/skipped notice arrives over SSE either way
  } finally {
    newSessionBtn.disabled = false;
  }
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
// The settings popover lives outside the composer (visible in bot view too):
// Escape and outside clicks close it like a normal popover. Card-dialog
// Escape is capture-phase and stops propagation, so layers close one by one.
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !settingsPanel.hidden) {
    settingsPanel.hidden = true;
    settingsToggle.setAttribute("aria-expanded", "false");
  }
});
document.addEventListener("click", (event) => {
  if (settingsPanel.hidden) return;
  if (event.target.closest("#settings") || event.target.closest("#settings-toggle")) return;
  settingsPanel.hidden = true;
  settingsToggle.setAttribute("aria-expanded", "false");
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
// Active cards (queued/running/review) are always in view; finished ones
// collapse into a history section that opens on click. Failures stay
// countable in the toggle label so they never vanish silently.
let historyOpen = false;

// ---- board drawer (<=900px) --------------------------------------------------
// On narrow screens the permanent sidebar cannot coexist with a usable chat,
// so the board becomes a right-hand drawer. Desktop (>=901px) keeps the
// always-visible sidebar; resizing up across the band clears the open state.
function setBoardOpen(open, { focusToggle = false } = {}) {
  document.body.classList.toggle("board-open", open);
  boardToggle.setAttribute("aria-expanded", String(open));
  boardScrim.hidden = !open;
  if (open) boardCloseBtn.focus({ preventScroll: true });
  else if (focusToggle) boardToggle.focus({ preventScroll: true });
}

function closeBoardDrawer() {
  if (document.body.classList.contains("board-open")) setBoardOpen(false);
}

boardToggle.addEventListener("click", () => {
  setBoardOpen(!document.body.classList.contains("board-open"));
});
boardCloseBtn.addEventListener("click", () => setBoardOpen(false, { focusToggle: true }));
boardScrim.addEventListener("click", () => setBoardOpen(false));
// A modal above the drawer (worker activity, queue choice) owns Escape and
// Tab while it is open — the drawer must not close or steal focus under it.
const modalAboveDrawerOpen = () => !cardActivityDialog.hidden || !queueChoice.hidden || !settingsPanel.hidden;
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("board-open") && !modalAboveDrawerOpen()) {
    setBoardOpen(false, { focusToggle: true });
  }
  if (event.key !== "Tab" || !document.body.classList.contains("board-open") || modalAboveDrawerOpen()) return;
  const drawerFocusables = [...document.querySelectorAll('#board button, #board select, #board input, #board [tabindex="0"]')].filter(
    (node) => !node.hidden && !node.disabled && node.getClientRects().length > 0,
  );
  if (!drawerFocusables.length) return;
  const first = drawerFocusables[0];
  const last = drawerFocusables[drawerFocusables.length - 1];
  if (!document.getElementById("board").contains(document.activeElement)) {
    first.focus({ preventScroll: true });
    event.preventDefault();
  } else if (event.shiftKey && document.activeElement === first) {
    last.focus({ preventScroll: true });
    event.preventDefault();
  } else if (!event.shiftKey && document.activeElement === last) {
    first.focus({ preventScroll: true });
    event.preventDefault();
  }
});
const wideQuery = window.matchMedia("(min-width: 901px)");
const onWide = (event) => {
  if (event.matches) setBoardOpen(false);
};
if (wideQuery.addEventListener) wideQuery.addEventListener("change", onWide);
else wideQuery.addListener?.(onWide);

function paintCardRow(card) {
  const row = el("li", `card ${card.status}`);
  const head = el("div", "card-head");
  head.append(
    el("span", "card-id", card.id),
    el("span", "card-title", card.title),
    el("span", `chip tier-${card.tier}`, card.tier),
    el("span", `chip status-${card.status}`, card.status),
  );
  row.append(head, el("div", "card-scope", card.scopeLabel));
  if (card.modelsLabel) row.append(el("div", "card-models", card.modelsLabel));
  if (card.branch) row.append(el("div", "card-branch", card.branch));
  if (card.botId) row.append(el("div", "card-branch", `bot: ${card.botId}`));
  if (card.failReason) row.append(el("div", "card-fail", card.failReason));
  if (card.activityLabel) row.append(el("div", "card-activity-label", card.activityLabel));
  if (card.usageLabel) row.append(el("div", "card-usage", card.usageLabel));
  if (card.hasActivity) {
    const viewWork = el("button", null, "view work");
    viewWork.type = "button";
    viewWork.addEventListener("click", () => openCardActivity(card.id, card.title));
    row.append(viewWork);
  }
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
  if (card.requeueable) {
    const requeue = el("button", null, "requeue");
    requeue.type = "button";
    requeue.addEventListener("click", async () => {
      requeue.disabled = true;
      await fetch(`/api/board/cards/${card.id}/requeue`, { method: "POST" }).catch(() => null);
      await loadBoard();
    });
    row.append(requeue);
  }
  return row;
}

async function loadBoard() {
  const response = await fetch("/api/board").catch(() => null);
  if (!response || !response.ok) return;
  const data = await response.json().catch(() => null);
  const filter = document.getElementById("board-filter")?.value || "";
  const allCards = (data && data.cards) || [];
  const visible = !filter
    ? allCards
    : filter === "__main"
      ? allCards.filter((c) => !c.botId)
      : allCards.filter((c) => c.botId === filter);
  const rows = boardView(visible);
  const { active, history } = partitionCards(rows);
  // Mobile drawer badge: active count, red when a failed/blocked card waits
  // in history ("!" when nothing is active but history needs attention).
  // Counts ALL cards, not the filtered view — a board filter must never
  // make the badge understate work that is still running.
  const activeCount = allCards.filter((c) => c.status === "queued" || c.status === "running" || c.status === "review").length;
  const hasAlert = allCards.some((c) => c.status === "failed" || c.status === "blocked");
  boardBadge.hidden = activeCount === 0 && !hasAlert;
  boardBadge.textContent = activeCount ? String(activeCount) : "!";
  boardBadge.classList.toggle("has-alert", hasAlert);
  boardToggle.classList.toggle("has-alert", hasAlert);
  boardToggle.title = `${activeCount} active card${activeCount === 1 ? "" : "s"}${hasAlert ? " · has failed/blocked history" : ""}`;
  boardList.replaceChildren();
  if (!rows.length) {
    boardList.append(el("li", "card-empty", "no cards yet"));
  } else {
    if (!active.length) boardList.append(el("li", "card-empty", "no active cards"));
    for (const card of active) boardList.append(paintCardRow(card));
    if (history.length) {
      const failed = history.filter((c) => c.status === "failed").length;
      const blocked = history.filter((c) => c.status === "blocked").length;
      const notes = [
        ...(failed ? [`${failed} failed`] : []),
        ...(blocked ? [`${blocked} blocked`] : []),
      ].join(" · ");
      const toggle = el(
        "button",
        "history-toggle",
        `${historyOpen ? "▾" : "▸"} history (${history.length})${notes ? ` · ${notes}` : ""}`,
      );
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(historyOpen));
      toggle.addEventListener("click", () => {
        historyOpen = !historyOpen;
        loadBoard();
      });
      const wrap = el("li", "history-row");
      wrap.append(toggle);
      boardList.append(wrap);
      if (historyOpen) {
        for (const card of history) boardList.append(paintCardRow(card));
      }
    }
  }
  await loadSessions();
  await loadBots();
}

// ---- worker activity -------------------------------------------------------
// Clicking "view work" on a card opens the recorded agent sessions (worker,
// red-team fixes, merger) exactly as the worker saw/spoke them. While a
// dialog is open the 3s board poll refreshes it, so turns keep arriving.
const cardActivityDialog = document.getElementById("card-activity");
const cardActivityBody = document.getElementById("card-activity-body");
const cardActivityTitle = document.getElementById("card-activity-title");
let openCardId = null;
let lastActivityJson = "";

function closeCardActivity() {
  openCardId = null;
  lastActivityJson = "";
  cardActivityDialog.hidden = true;
}

async function openCardActivity(id, title) {
  openCardId = id;
  lastActivityJson = "";
  cardActivityTitle.textContent = title ? `${id} — ${title}` : `Worker activity — ${id}`;
  cardActivityDialog.hidden = false;
  cardActivityBody.replaceChildren(el("div", "card-branch", "loading worker activity…"));
  document.getElementById("card-activity-close").focus();
  await refreshCardActivity();
}

async function refreshCardActivity() {
  const id = openCardId;
  if (!id) return;
  const response = await fetch(`/api/board/cards/${encodeURIComponent(id)}/activity`).catch(() => null);
  if (openCardId !== id) return; // closed or switched while loading
  if (!response || !response.ok) {
    if (response && response.status === 404) return closeCardActivity(); // board reset under us
    cardActivityBody.replaceChildren(el("div", "card-fail", "could not load the worker transcript"));
    return;
  }
  const data = await response.json().catch(() => null);
  if (openCardId !== id || !data) return;
  const json = JSON.stringify(data);
  if (json === lastActivityJson) return; // unchanged: keep scroll, selection and open sections
  lastActivityJson = json;
  const scrollTop = cardActivityBody.scrollTop;
  paintCardActivity(data);
  cardActivityBody.scrollTop = scrollTop;
}

function paintCardActivity(data) {
  const openPrompts = new Set(
    [...cardActivityBody.querySelectorAll("details.activity-prompt")]
      .filter((d) => d.open)
      .map((d) => d.dataset.session),
  );
  cardActivityBody.replaceChildren();
  const sessions = data.sessions || [];
  if (!sessions.length) {
    cardActivityBody.append(el("div", "card-branch", "No worker activity recorded yet."));
    return;
  }
  cardActivityBody.append(el("div", "card-branch", `${data.turns || 0} worker turns · ${data.tools || 0} tools`));
  for (const session of sessions) {
    const section = el("section", "activity-session");
    const head = el("div", "activity-session-head");
    head.append(
      el("span", "activity-role", session.role || "worker"),
      el("span", null, session.name || ""),
      el("span", "activity-meta", `${session.turns || 0} turns · ${session.tools || 0} tools`),
      el("span", `activity-meta activity-outcome ${session.outcome || "open"}`, session.outcome || "open"),
    );
    if (session.startedAt) head.append(el("span", "activity-meta", new Date(session.startedAt).toLocaleString()));
    section.append(head);
    if (session.error) section.append(el("div", "card-fail", session.error));
    if (session.prompt) {
      const prompt = el("details", "activity-prompt");
      prompt.dataset.session = String(session.id);
      prompt.open = openPrompts.has(String(session.id)); // a live repaint must not collapse what the user is reading
      prompt.append(el("summary", null, "task prompt"), el("pre", "tool-output", session.prompt));
      section.append(prompt);
    }
    for (const message of session.messages || []) {
      const view = messageView({ id: `${session.id}-${message.id}`, role: message.role, blocks: message.blocks || [] });
      const row = el("article", `message ${view.role} activity-message`);
      for (const block of view.blocks) {
        const node = paintBlock(block);
        if (node) row.append(node);
      }
      section.append(row);
    }
    cardActivityBody.append(section);
  }
}

document.getElementById("card-activity-close").addEventListener("click", closeCardActivity);
cardActivityDialog.addEventListener("click", (event) => {
  if (event.target === cardActivityDialog) closeCardActivity();
});
// Capture phase: runs before the drawer Escape handler (bubble) so one
// Escape closes only this dialog, never the drawer underneath it.
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key === "Escape" && openCardId) {
      closeCardActivity();
      event.stopPropagation();
    }
  },
  true,
);

let currentBotId = null;
let currentBotSessionFile = null;
let botSessionSignature = "";
let botViewGeneration = 0;
let botsData = { general: null, bots: [] };
let optimisticBotText = null;
let botTranscriptSeq = 0;
let restoredLastBot = false;
const LAST_BOT_KEY = "cenacle:lastBotId";
const LEGACY_LAST_BOT_KEY = "pidesk-mini:lastBotId"; // pre-rename key, migrated on first read
function rememberLastBot(id) {
  try {
    if (id) localStorage.setItem(LAST_BOT_KEY, id);
    else localStorage.removeItem(LAST_BOT_KEY);
    localStorage.removeItem(LEGACY_LAST_BOT_KEY); // never resurrect the old preference
  } catch {}
}
function storedLastBotId() {
  try {
    const current = localStorage.getItem(LAST_BOT_KEY);
    if (current) return current;
    const legacy = localStorage.getItem(LEGACY_LAST_BOT_KEY);
    if (legacy) {
      localStorage.setItem(LAST_BOT_KEY, legacy);
      localStorage.removeItem(LEGACY_LAST_BOT_KEY);
      return legacy;
    }
    return current;
  } catch {
    return null;
  }
}
// ---- Voice mode (client-side only; the server stores just the flag) ----
// Browser SpeechRecognition hears the user, speechSynthesis speaks. The
// state machine lives in voice.js; this block is only adapters + wiring.
const voiceToggleBtn = document.getElementById("voice-toggle");
const voiceBar = document.getElementById("voice-bar");
const voiceStateEl = document.getElementById("voice-state");
const voiceLiveEl = document.getElementById("voice-live");
const voiceLangSelect = document.getElementById("voice-lang");
const voiceDraftRow = document.getElementById("voice-draft-row");
const voiceDraftEl = document.getElementById("voice-draft");
const voicePrevBtn = document.getElementById("voice-prev");
const voiceRepeatBtn = document.getElementById("voice-repeat");
const voiceNextBtn = document.getElementById("voice-next");
const voiceCaptionEl = document.getElementById("voice-caption");
const voiceMuteBtn = document.getElementById("voice-mute");
const voiceEndBtn = document.getElementById("voice-end");
const voiceModeDictBtn = document.getElementById("voice-mode-dict");
const voiceModeChatBtn = document.getElementById("voice-mode-chat");
const VOICE_KEY = "cenacle:voice";
let voiceEnabled = false;
let voiceLangNow = "fa";
let voiceKind = "dictation"; // "dictation" (readback+confirm) | "chat" (realtime, no confirm)
let voiceNotice = "";
let voiceMuted = false;
let currentCaption = "";
let lastCaptionText = "";
let lastVoiceInfo = {};
let prevWorking = false;
let mainSpokenPrimed = false;
let prevSessionFile = null;
let botSpokenPrimedGen = -1;
const spokenKeysMain = new Set();
const spokenKeysBot = new Set();
let navMain = new MessageNavigator();
let navBot = new MessageNavigator();

const VOICE_STATE_TEXT = {
  fa: {
    idle: "در حال شنیدن… «هی سناکل» بگو",
    recording: "در حال ضبط… چند ثانیه سکوت یعنی پایان",
    readback: "خواندن متن شما…",
    confirm: "درست شنیدم؟ «بله» یا «نه» بگو",
    speaking: "در حال صحبت…",
    listening: "در حال گوش دادن… حرف بزن",
    thinking: "در حال فکر…",
    off: "",
  },
  en: {
    idle: "Listening… say “hey cenacle”",
    recording: "Recording… a few seconds of silence finishes",
    readback: "Reading your words back…",
    confirm: "Did I hear that right? Say yes or no",
    speaking: "Speaking… interrupt anytime",
    listening: "Listening… just talk",
    thinking: "Thinking…",
    off: "",
  },
};
const voiceLangTag = () => (voiceLangNow === "en" ? "en-US" : "fa-IR");
function activeNav() {
  return currentBotId ? navBot : navMain;
}
function paintVoiceBar(state, info = {}) {
  if (!voiceBar) return;
  lastVoiceInfo = info;
  voiceBar.dataset.state = state;
  voiceBar.classList.toggle("muted", voiceMuted && state !== "off");
  const mutedText = voiceLangNow === "en" ? "Microphone muted" : "میکروفون بی‌صدا است";
  if (voiceStateEl) {
    voiceStateEl.textContent =
      voiceNotice || (voiceMuted && state !== "off" ? mutedText : VOICE_STATE_TEXT[voiceLangNow][state]) || state;
  }
  if (voiceLiveEl) {
    const live = info.partial
      ? info.partial
      : state === "recording"
        ? info.interim
          ? info.draft
            ? `${info.draft} ${info.interim}`
            : info.interim
          : info.draft || ""
        : state === "confirm" || state === "readback"
          ? info.draft || ""
          : "";
    voiceLiveEl.textContent = live || "";
  }
  if (voiceCaptionEl) {
    voiceCaptionEl.textContent =
      state === "speaking"
        ? currentCaption
        : info.interim && (state === "idle" || state === "confirm" || state === "readback")
          ? `${voiceLangNow === "en" ? "Heard: " : "شنیدم: "}${info.interim}`
          : state === "idle"
            ? lastCaptionText
            : "";
  }
  const draftText = info.draft || info.lastDraft || "";
  if (voiceDraftRow) voiceDraftRow.hidden = !draftText || state === "recording" || state === "readback";
  if (voiceDraftEl) voiceDraftEl.textContent = state === "confirm" ? "" : draftText; // live area already shows it big
  const noNav = !activeNav().current();
  for (const btn of [voicePrevBtn, voiceRepeatBtn, voiceNextBtn]) if (btn) btn.disabled = noNav;
}
function setVoiceNotice(text) {
  voiceNotice = text;
  paintVoiceBar(activeVoiceState(), {});
}

// --- TTS adapter: ChunkSpeaker (voice.js) over speechSynthesis -------
// Platforms differ wildly, all probed live 2026-12-12: Android Chrome
// drops utterances made without a user gesture with NO end/error event;
// Linux browsers may have zero voices and park the queue in "pending"
// forever; voices load async everywhere. Defenses: prime inside the
// toggle click (gesture unlock), wait briefly for voices, fall back to
// any available voice, and a per-chunk watchdog so speech (and the
// session loop) ALWAYS terminates.
function pickVoice() {
  const synth = window.speechSynthesis;
  if (!synth) return null;
  const voices = synth.getVoices() || [];
  if (!voices.length) return null;
  const tag = voiceLangTag().toLowerCase();
  // Language match ONLY. A wrong-language default voice reading Persian
  // is silent gibberish (Chrome on Linux: no fa voice exists, default is
  // Google Deutsch — probed live 2026-12-12), and it blocks the server
  // fallback below from ever engaging.
  return (
    voices.find((v) => v.lang && v.lang.toLowerCase() === tag) ||
    voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(tag.slice(0, 2))) ||
    null
  );
}

// --- Server voice fallback -------------------------------------------
// When the browser has no voice for the language, utterances go to
// POST /api/tts (espeak-ng on the server) and play here as audio.
// Browser voices always win when they exist (the phone path is
// unchanged). Failures degrade to the captions notice, never silence.
let serverAudio = null;
let serverAudioAbort = null;
let serverTtsToken = 0;
function stopServerTts() {
  serverTtsToken += 1;
  try {
    serverAudioAbort?.abort();
  } catch {}
  serverAudioAbort = null;
  try {
    serverAudio?.pause();
  } catch {}
  serverAudio = null;
}
/** One server-relay utterance: cb(true) played, cb(false) failed. */
function playServerAudio(text, live, cb) {
  const token = ++serverTtsToken;
  const myLive = () => live() && token === serverTtsToken;
  let settled = false;
  const done = (ok) => {
    if (settled || !myLive()) return;
    settled = true;
    cb(ok);
  };
  (async () => {
    let fetchTimer = null;
    try {
      serverAudioAbort = new AbortController();
      // A hung relay must cascade to the next tier fast, not sit until
      // the chunk watchdog (minutes, for one long chunk).
      fetchTimer = setTimeout(() => {
        try {
          serverAudioAbort.abort();
        } catch {}
      }, 25000);
      const resp = await fetch("/api/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, lang: voiceLangNow }),
        signal: serverAudioAbort.signal,
      });
      if (!resp.ok) throw new Error(`tts ${resp.status}`);
      if (!myLive()) return;
      const blob = await resp.blob();
      clearTimeout(fetchTimer);
      if (!myLive()) return;
      const audio = new Audio(URL.createObjectURL(blob));
      serverAudio = audio;
      audio.onended = () => {
        URL.revokeObjectURL(audio.src);
        if (serverAudio === audio) serverAudio = null;
        done(true);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(audio.src);
        if (serverAudio === audio) serverAudio = null;
        done(false);
      };
      await audio.play();
    } catch {
      clearTimeout(fetchTimer);
      done(false);
    }
  })();
}
// --- On-device neural voice -------------------------------------------
// When the browser has no voice for the language, synthesize locally:
// transformers.js (lazy CDN import) + Meta MMS-TTS ONNX (quantized,
// ~38MB) downloaded once into THIS device's cache and run in WASM —
// zero server load, intelligible Persian. Second tier of playBestTts
// (below the server Edge relay). The fa weights are the community
// ONNX conversion of facebook/mms-tts-fas (payam1394/traxlate-mms-tts-fas).
const ONDEVICE_LIB_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2/dist/transformers.min.js";
const ONDEVICE_MODELS = {
  fa: "payam1394/traxlate-mms-tts-fas", // facebook/mms-tts-fas (ONNX, q8 ≈ 38MB)
  en: "payam1394/traxlate-mms-tts-eng",
};
const onDevicePromises = {};
let onDeviceToken = 0;
let onDeviceAudio = null;

function ensureOnDeviceTts() {
  const lang = voiceLangNow === "en" ? "en" : "fa";
  if (!onDevicePromises[lang]) {
    const p = (async () => {
      const { pipeline } = await import(ONDEVICE_LIB_URL);
      const tts = await pipeline("text-to-speech", ONDEVICE_MODELS[lang], {
        dtype: "q8",
        progress_callback: (prog) => {
          if (prog?.status === "downloading" && typeof prog.progress === "number" && String(prog.file || "").includes("onnx")) {
            setVoiceNotice(
              voiceLangNow === "en"
                ? `Downloading the on-device voice… ${Math.round(prog.progress)}%`
                : `در حال دانلود صدای فارسی روی این دستگاه… ${Math.round(prog.progress)}٪`,
            );
          }
        },
      });
      clearDownloadNotice();
      return tts;
    })();
    // A failed load must not poison later utterances: clear the cache so
    // the next speak retries (per-chunk fallback to espeak runs meanwhile).
    p.catch(() => {
      if (onDevicePromises[lang] === p) delete onDevicePromises[lang];
    });
    onDevicePromises[lang] = p;
  }
  return onDevicePromises[lang];
}

function stopOnDeviceTts() {
  onDeviceToken += 1;
  try {
    onDeviceAudio?.pause();
  } catch {}
  onDeviceAudio = null;
}

/** One on-device utterance: cb(true) played, cb(false) failed. */
function playOnDeviceAudio(text, live, cb) {
  const token = ++onDeviceToken;
  const myLive = () => live() && token === onDeviceToken;
  let settled = false;
  const done = (ok) => {
    if (settled || !myLive()) return;
    settled = true;
    cb(ok);
  };
  (async () => {
    try {
      const tts = await ensureOnDeviceTts();
      if (!myLive()) return;
      const out = await tts(text);
      if (!myLive()) return;
      const blob = new Blob([floatPcmToWav(out.audio, out.sampling_rate)], { type: "audio/wav" });
      const audio = new Audio(URL.createObjectURL(blob));
      onDeviceAudio = audio;
      audio.onended = () => {
        URL.revokeObjectURL(audio.src);
        if (onDeviceAudio === audio) onDeviceAudio = null;
        done(true);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(audio.src);
        if (onDeviceAudio === audio) onDeviceAudio = null;
        done(false);
      };
      await audio.play();
    } catch {
      done(false);
    }
  })();
}

let ttsChainToken = 0;
function stopBestTts() {
  ttsChainToken += 1;
  stopOnDeviceTts();
  stopServerTts();
}
const captionsOnlyNoticeText = () =>
  voiceLangNow === "en"
    ? "No speech output available — replies will show as captions only."
    : "خواندن صوتی در دسترس نیست؛ پاسخ‌ها فقط به‌صورت زیرنویس نمایش داده می‌شوند.";
/** Output tier chain for one chunk: server relay (/api/tts — Edge neural
 *  voices relayed from Microsoft, espeak inside the server as last
 *  resort) → on-device MMS → captions + notice. Never silent. */
function playBestTts(text, cbs, { quiet = false } = {}) {
  const token = ++ttsChainToken;
  const live = () => token === ttsChainToken;
  let settled = false;
  const succeed = () => {
    if (settled || !live()) return;
    settled = true;
    cbs?.onend?.();
  };
  const failAll = () => {
    if (settled || !live()) return;
    settled = true;
    if (!quiet) setVoiceNotice(captionsOnlyNoticeText());
    cbs?.onerror?.();
  };
  playServerAudio(text, live, (ok) => {
    if (settled || !live()) return;
    if (ok) return succeed();
    playOnDeviceAudio(text, live, (ok2) => {
      if (settled || !live()) return;
      if (ok2) succeed();
      else failAll();
    });
  });
}

const speakerDrivers = {
  createUtterance: (chunk) => {
    const v = pickVoice();
    if (!v) return { bestTts: chunk }; // no browser voice: chained tiers speak it (server relay -> on-device -> captions)
    const u = new SpeechSynthesisUtterance(chunk);
    u.voice = v;
    u.lang = v.lang;
    u.rate = 1.05;
    return u;
  },
  speakUtterance: (u, cbs) => {
    if (u.bestTts != null) {
      playBestTts(u.bestTts, cbs);
      return;
    }
    u.onend = cbs.onend;
    u.onerror = cbs.onerror;
    window.speechSynthesis.speak(u);
  },
  cancelAll: () => {
    try {
      window.speechSynthesis?.cancel();
    } catch {}
    stopBestTts();
  },
};
const chunkSpeaker = new ChunkSpeaker(speakerDrivers);
// Server/on-device tiers have no long-utterance cutoff (mp3/WAV blobs,
// not speechSynthesis): speak the whole text as ONE chunk so a readback
// («درست شنیدم؟» + draft) has no per-sentence relay latency between
// the question and the sentence itself.
const chunkSpeakerLong = new ChunkSpeaker({ ...speakerDrivers, singleChunkMaxChars: 1500 });
let adapterGen = 0;
let ttsPrimed = false;
function primeSpeechSynthesis() {
  if (ttsPrimed) return;
  ttsPrimed = true;
  const word = voiceLangNow === "en" ? "Hi" : "سلام";
  // No browser voice for this language (Linux Chrome fa): prime with
  // the chained tiers (server Edge relay first) — gesture unlock and
  // an audible "mic on" either way.
  if (!pickVoice()) {
    playBestTts(word, {}, { quiet: true });
    return;
  }
  const synth = window.speechSynthesis;
  if (!synth) return;
  try {
    // A real (short) word at full volume inside the toggle click: the
    // gesture unlock Android Chrome requires, and an audible "mic on".
    const u = new SpeechSynthesisUtterance(word);
    synth.speak(u);
  } catch {}
}
function speakAdapter(text, onend) {
  const synth = window.speechSynthesis;
  const gen = ++adapterGen;
  const begin = () => {
    if (gen !== adapterGen) return;
    currentCaption = text;
    lastCaptionText = text;
    paintVoiceBar(activeVoiceState(), lastVoiceInfo);
    const startSpeaking = () => {
      if (gen !== adapterGen) return;
      const speaker = pickVoice() ? chunkSpeaker : chunkSpeakerLong;
      speaker.speak(text, () => {
        if (gen === adapterGen) {
          currentCaption = "";
          paintVoiceBar(activeVoiceState(), lastVoiceInfo);
        }
        onend?.();
      });
    };
    // No browser voice: the server relay speaks immediately; warm the
    // on-device model in the background so it is ready if the relay
    // ever fails on this device. Watchdog still guards every chunk.
    if (pickVoice()) startSpeaking();
    else {
      ensureOnDeviceTts().catch(() => {});
      startSpeaking();
    }
  };
  // No speechSynthesis at all: begin() routes every chunk to the server
  // voice; if that fails too, playBestTts raises the captions notice.
  if (!synth || synth.getVoices().length > 0) {
    begin();
    return;
  }
  let settled = false;
  const onVoices = () => {
    if (settled) return;
    settled = true;
    synth.removeEventListener?.("voiceschanged", onVoices);
    clearTimeout(waitH);
    if (gen !== adapterGen) return;
    // Voices may still be empty, or have no match for this language:
    // begin() anyway — createUtterance picks a browser voice when one
    // matches, else the server voice, else captions (playBestTts).
    begin();
  };
  const waitH = setTimeout(onVoices, 1500);
  if (synth.addEventListener) synth.addEventListener("voiceschanged", onVoices);
  else onVoices();
}
function stopSpeakAdapter() {
  adapterGen += 1;
  currentCaption = "";
  chunkSpeaker.cancel();
  chunkSpeakerLong.cancel();
}

// --- Recognition adapter (continuous; auto-restarts while voice is on) ---
const SRClass = window.SpeechRecognition || window.webkitSpeechRecognition || null;
let recognition = null;
let recognitionWanted = false;
let recognitionRestart = null;
let recognitionErrors = 0;
const fallbackHearingNoticeText = () =>
  voiceLangNow === "en"
    ? "Browser hearing isn't working here — listening on this device instead."
    : "گوش مرورگر اینجا کار نمی‌کند — با مدل روی دستگاه گوش می‌دهم.";
const recorderFailNoticeText = () =>
  voiceLangNow === "en"
    ? "Fallback hearing isn't available — type instead, or open this page in Chrome."
    : "شنیدن جایگزین در دسترس نیست — تایپ کن، یا این صفحه را در Chrome باز کن.";
/** Browser recognition is missing/dead on this device: hear on-device
 *  (sherpa below) instead of fake-listening or dying; the recorder/
 *  server tier remains underneath sherpa. */
function fallBackToRecorder() {
  recognitionWanted = false;
  startSherpaLoop();
  setVoiceNotice(fallbackHearingNoticeText());
}
function ensureRecognition() {
  if (recognition || !SRClass) return;
  const rec = new SRClass();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = voiceLangTag();
  rec.onresult = (event) => {
    if (voiceMuted) return;
    recognitionErrors = 0;
    let interim = "";
    const finals = [];
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const r = event.results[i];
      const txt = r && r[0] ? r[0].transcript || "" : "";
      if (r?.isFinal) finals.push(txt);
      else interim += txt;
    }
    if (interim) voiceSession.hear({ text: interim, final: false });
    for (const f of finals) voiceSession.hear({ text: f, final: true });
  };
  rec.onerror = (event) => {
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      recognitionWanted = false;
      setVoiceNotice(voiceLangNow === "en" ? "Microphone permission denied — allow it in the browser, then toggle voice again." : "دسترسی میکروفون رد شد — در مرورگر اجازه بده و دوباره صوت را روشن کن.");
    } else if (event.error === "audio-capture") {
      setVoiceNotice(voiceLangNow === "en" ? "No microphone found." : "میکروفونی پیدا نشد.");
    } else if (event.error === "network" || event.error === "language-not-supported") {
      // The browser HAS SpeechRecognition and captures the mic, but its
      // service is unusable here: Brave dies network-dead in <1s on
      // every platform (probed live 2026-12-12; Chrome on the same
      // machine sustains sessions), Safari may reject fa-IR outright.
      // Retrying would spin the loop while the bar claims "listening":
      // stop asking the browser and hear via the server instead.
      fallBackToRecorder();
    }
  };
  rec.onend = () => {
    if (recognition === rec) recognition = null;
    if (recognitionWanted && voiceEnabled) {
      clearTimeout(recognitionRestart);
      recognitionRestart = setTimeout(() => {
        recognitionErrors += 1;
        if (recognitionErrors < 12) {
          ensureRecognition();
        } else {
          // Retrying forever in silence would leave the bar claiming we
          // are listening while nothing is: hear via the server instead.
          fallBackToRecorder();
        }
      }, 250);
    }
  };
  recognition = rec;
  try {
    rec.start();
  } catch {
    // start() can throw transiently (already-started races on Android,
    // no gesture on auto-restore). Retry with backoff instead of dying
    // silently mid-loop; only after repeated failures do we notice out.
    recognition = null;
    if (voiceEnabled && recognitionWanted) {
      recognitionErrors += 1;
      if (recognitionErrors < 12) {
        clearTimeout(recognitionRestart);
        recognitionRestart = setTimeout(ensureRecognition, 300);
      } else {
        fallBackToRecorder();
      }
    }
  }
}
function startRecognitionLoop() {
  if (voiceKind === "chat") {
    startSherpaLoop(voiceLangNow === "en" ? "en" : "fa");
    return;
  }
  if (recorderMode) {
    if (sherpaActive) startSherpaLoop();
    else startRecorderLoop();
    return;
  }
  if (!SRClass) {
    // No browser recognition at all (Firefox, iOS Chrome/WebKit):
    // hear on-device (sherpa) instead of degrading to read-only.
    startSherpaLoop();
    return;
  }
  recognitionWanted = true;
  ensureRecognition();
}
function stopRecognitionLoop() {
  recognitionWanted = false;
  clearTimeout(recognitionRestart);
  recognitionRestart = null;
  try {
    recognition?.stop();
  } catch {}
  recognition = null;
  stopSherpaLoop();
  stopRecorderLoop();
}

// --- Recorder input fallback (no working SpeechRecognition) ----------
// The mic is recorded locally, segmented by silence, decoded to 16kHz
// WAV in-page, and transcribed by POST /api/stt. Finals feed
// voiceSession.hear() exactly like browser finals, so the state
// machine (silence-end, readback confirm, echo-ignore) is unchanged.
// Runs only when browser recognition is missing/dead (see above);
// browser recognition always wins where it works.
let recorderMode = false;
let recorderWanted = false;
let recorderStream = null;
let recorderCtx = null;
let recorderAnalyser = null;
let recorderMedia = null;
let recorderTick = null;
let recorderChunks = [];
let recorderRecording = false;
let recorderSpeechMs = 0;
let recorderQuietMs = 0;
let recorderHotMs = 0;
let recorderUploading = false;
let recorderPendingBlob = null;
const REC_TICK_MS = 100;
const REC_RMS_THRESHOLD = 0.02;
const REC_QUIET_END_MS = 1200;
const REC_MIN_SPEECH_MS = 600;
const REC_MAX_SEGMENT_MS = 20000;

function recorderTickFn() {
  if (!recorderAnalyser || !recorderMedia) return;
  const buf = new Float32Array(recorderAnalyser.fftSize);
  recorderAnalyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) sum += v * v;
  const rms = Math.sqrt(sum / buf.length);
  const loud = rms > REC_RMS_THRESHOLD;
  if (recorderRecording) {
    if (loud) {
      recorderSpeechMs += REC_TICK_MS;
      recorderQuietMs = 0;
    } else {
      recorderQuietMs += REC_TICK_MS;
    }
    if ((recorderQuietMs >= REC_QUIET_END_MS && recorderSpeechMs >= REC_MIN_SPEECH_MS) || recorderSpeechMs + recorderQuietMs >= REC_MAX_SEGMENT_MS) {
      try {
        recorderMedia.stop();
      } catch {}
    }
  } else if (loud) {
    recorderHotMs += REC_TICK_MS;
    if (recorderHotMs >= 2 * REC_TICK_MS) {
      recorderChunks = [];
      recorderSpeechMs = recorderHotMs;
      recorderQuietMs = 0;
      recorderRecording = true;
      try {
        recorderMedia.start(250);
      } catch {
        recorderRecording = false;
      }
    }
  } else {
    recorderHotMs = 0;
  }
}

async function blobToWav16k(blob) {
  const decoded = await recorderCtx.decodeAudioData(await blob.arrayBuffer());
  const rate = 16000;
  const ratio = decoded.sampleRate / rate;
  const ch0 = decoded.getChannelData(0);
  const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;
  const outLen = Math.max(1, Math.floor(ch0.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(ch0.length - 1, Math.floor(i * ratio));
    let v = ch1 ? (ch0[idx] + ch1[idx]) / 2 : ch0[idx];
    v = Math.max(-1, Math.min(1, v));
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const buf = new ArrayBuffer(44 + pcm.byteLength);
  const dv = new DataView(buf);
  const wstr = (o, s) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i));
  };
  wstr(0, "RIFF");
  dv.setUint32(4, 36 + pcm.byteLength, true);
  wstr(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  wstr(36, "data");
  dv.setUint32(40, pcm.byteLength, true);
  new Int16Array(buf, 44).set(pcm);
  return new Blob([buf], { type: "audio/wav" });
}

async function finalizeRecorderSegment() {
  recorderPendingBlob = new Blob(recorderChunks, { type: recorderChunks[0]?.type || "audio/webm" });
  recorderChunks = [];
  if (recorderUploading) return;
  recorderUploading = true;
  try {
    while (recorderPendingBlob) {
      const blob = recorderPendingBlob;
      recorderPendingBlob = null;
      if (!blob.size || voiceMuted || !voiceEnabled) continue;
      try {
        const wav = await blobToWav16k(blob);
        const resp = await fetch(`/api/stt?lang=${voiceLangNow}`, {
          method: "POST",
          headers: { "content-type": "audio/wav" },
          body: wav,
        });
        if (!resp.ok) throw new Error(`stt ${resp.status}`);
        const { text } = await resp.json();
        if (text && !voiceMuted && voiceEnabled) voiceSession.hear({ text, final: true });
      } catch {
        if (voiceEnabled) setVoiceNotice(recorderFailNoticeText());
      }
    }
  } finally {
    recorderUploading = false;
  }
}

function startRecorderLoop() {
  recorderMode = true;
  if (recorderWanted) return;
  if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) {
    setVoiceNotice(recorderFailNoticeText());
    return;
  }
  recorderWanted = true;
  (async () => {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      recorderWanted = false;
      setVoiceNotice(
        e?.name === "NotFoundError"
          ? voiceLangNow === "en"
            ? "No microphone found."
            : "میکروفونی پیدا نشد."
          : voiceLangNow === "en"
            ? "Microphone permission denied — allow it in the browser, then toggle voice again."
            : "دسترسی میکروفون رد شد — در مرورگر اجازه بده و دوباره صوت را روشن کن.",
      );
      return;
    }
    if (!recorderWanted) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    recorderStream = stream;
    recorderCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = recorderCtx.createMediaStreamSource(stream);
    recorderAnalyser = recorderCtx.createAnalyser();
    recorderAnalyser.fftSize = 2048;
    src.connect(recorderAnalyser);
    const mime =
      ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((m) => window.MediaRecorder.isTypeSupported?.(m)) || "";
    try {
      recorderMedia = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch {
      recorderWanted = false;
      setVoiceNotice(recorderFailNoticeText());
      return;
    }
    recorderMedia.ondataavailable = (e) => {
      if (e.data?.size) recorderChunks.push(e.data);
    };
    recorderMedia.onstop = () => {
      recorderRecording = false;
      void finalizeRecorderSegment();
    };
    recorderTick = setInterval(recorderTickFn, REC_TICK_MS);
  })();
}

function stopRecorderLoop() {
  recorderWanted = false;
  if (recorderTick) {
    clearInterval(recorderTick);
    recorderTick = null;
  }
  try {
    if (recorderMedia?.state === "recording") recorderMedia.stop();
  } catch {}
  recorderMedia = null;
  recorderChunks = [];
  recorderPendingBlob = null;
  recorderRecording = false;
  try {
    recorderStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  recorderStream = null;
  try {
    recorderCtx?.close();
  } catch {}
  recorderCtx = null;
  recorderAnalyser = null;
}

// --- Sherpa on-device hearing (no SpeechRecognition needed) -----------
// sherpa-onnx WASM runtime vendored under /sherpa/ (Apache-2.0, see
// public/sherpa/README.provenance.txt) + Shenava Persian streaming
// model (~70MB int8) fetched once from Hugging Face into MEMFS and
// cached in Cache Storage on THIS device — works in every browser,
// zero server load. Streaming partials feed hear() like SR events;
// endpoint finals come from sherpa's own endpoint rules.
const SHERPA_MODELS = {
  fa: {
    base: "https://huggingface.co/Reza2kn/Shenava-Rizeh-v1.6-sherpa-onnx/resolve/main/",
    files: [
      ["encoder.onnx", "streaming/encoder.int8.onnx"],
      ["decoder.onnx", "decoder.int8.onnx"],
      ["joiner.onnx", "joiner.int8.onnx"],
      ["tokens.txt", "tokens.txt"],
    ],
    modelType: "nemo_transducer",
    decodingMethod: "modified_beam_search",
    rule1: 2.4,
    rule2: 1.2,
  },
  en: {
    base: "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/main/",
    files: [
      ["encoder.onnx", "encoder-epoch-99-avg-1.int8.onnx"],
      ["decoder.onnx", "decoder-epoch-99-avg-1.int8.onnx"],
      ["joiner.onnx", "joiner-epoch-99-avg-1.int8.onnx"],
      ["tokens.txt", "tokens.txt"],
    ],
    modelType: "",
    decodingMethod: "greedy_search",
    rule1: 1.2, // snappy endpointing for realtime chat
    rule2: 0.8,
  },
};
let sherpaActive = false;
let sherpaWanted = false;
const sherpaPromises = {};
let sherpaRecognizer = null;
let sherpaStreamObj = null;
let sherpaMediaStream = null;
let sherpaCtx = null;
let sherpaSourceNode = null;
let sherpaProcessorNode = null;
let sherpaRecordRate = 16000;

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`script ${src}`));
    document.head.appendChild(s);
  });
}

async function fetchSherpaModelFile(name, url) {
  let cache = null;
  try {
    cache = await caches.open("cenacle-sherpa-v1");
  } catch {}
  if (cache) {
    const hit = await cache.match(url).catch(() => null);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  }
  // One transient network hiccup mid-download (HF edges throttle/reset)
  // must not kill the whole hearing tier: retry the file twice.
  let buf = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 3 && !buf; attempt++) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`model ${name} ${resp.status}`);
      const total = Number(resp.headers.get("content-length") || 0);
      // Acquire the reader ONLY on the progress path: getReader() locks
      // the body, and the arrayBuffer() fallback then throws
      // "body stream is locked" (tokens.txt arrives chunked, no length).
      const reader = total > 0 ? resp.body?.getReader() : null;
      if (reader) {
        const chunks = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          if (name === "encoder.onnx") {
            const pct = Math.round((received / total) * 100);
            setVoiceNotice(
              voiceLangNow === "en"
                ? `Downloading the on-device hearing model… ${pct}%`
                : `در حال دانلود مدل شنیدن روی این دستگاه… ${pct}٪`,
            );
          }
        }
        buf = new Uint8Array(received);
        let off = 0;
        for (const c of chunks) {
          buf.set(c, off);
          off += c.length;
        }
      } else {
        buf = new Uint8Array(await resp.arrayBuffer());
      }
    } catch (err) {
      lastErr = err;
      buf = null;
    }
  }
  if (!buf) throw lastErr || new Error(`model ${name}`);
  try {
    await cache?.put(url, new Response(buf.slice().buffer));
  } catch {}
  return buf;
}

function ensureSherpaRecognizer(langKey = "fa") {
  const model = SHERPA_MODELS[langKey] || SHERPA_MODELS.fa;
  if (!sherpaPromises[langKey]) {
    sherpaPromises[langKey] = (async () => {
      await loadClassicScript("/sherpa/sherpa-onnx-asr.js");
      const Mod = (window.Module = window.Module || {});
      const ready = new Promise((res) => {
        Mod.onRuntimeInitialized = res;
      });
      // Absolute /sherpa/ resolution: the glue's scriptDirectory is
      // unreliable for dynamically-inserted scripts (it resolved the
      // .data package at the server root → 404 → runtime abort).
      Mod.locateFile = (path) => "/sherpa/" + path.split("/").pop();
      await loadClassicScript("/sherpa/sherpa-onnx-wasm-main-asr.js");
      await ready;
      const FSglobal = window.FS || Mod.FS;
      for (const [name, rel] of model.files) {
        FSglobal.writeFile(name, await fetchSherpaModelFile(name, model.base + rel));
      }
      const recognizer = window.createOnlineRecognizer(Mod, {
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: "./encoder.onnx", decoder: "./decoder.onnx", joiner: "./joiner.onnx" },
          paraformer: { encoder: "", decoder: "" },
          zipformer2Ctc: { model: "" },
          nemoCtc: { model: "" },
          toneCtc: { model: "" },
          tokens: "./tokens.txt",
          numThreads: 1,
          provider: "cpu",
          debug: 0,
          modelType: model.modelType,
          modelingUnit: "cjkchar",
          bpeVocab: "",
        },
        decodingMethod: model.decodingMethod,
        maxActivePaths: 4,
        enableEndpoint: 1,
        rule1MinTrailingSilence: model.rule1,
        rule2MinTrailingSilence: model.rule2,
        rule3MinUtteranceLength: 20,
        hotwordsFile: "",
        hotwordsScore: 1.5,
        ctcFstDecoderConfig: { graph: "", maxActive: 3000 },
        ruleFsts: "",
        ruleFars: "",
      });
      for (const [name] of model.files) {
        try {
          FSglobal.unlink(name); // weights now live in the recognizer
        } catch {}
      }
      clearDownloadNotice();
      return recognizer;
    })();
    sherpaPromises[langKey].catch(() => {
      delete sherpaPromises[langKey];
    });
  }
  return sherpaPromises[langKey];
}

function startSherpaLoop(langKey = "fa") {
  recorderMode = true;
  if (sherpaWanted) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    setVoiceNotice(recorderFailNoticeText());
    return;
  }
  // Create + resume the AudioContext SYNCHRONOUSLY, still inside the
  // toggle click's call stack: created after the recognizer-load awaits
  // it starts "suspended" and onaudioprocess never fires (deaf sherpa).
  try {
    sherpaCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    sherpaCtx.resume().catch(() => {});
  } catch {
    sherpaCtx = null;
  }
  const myCtx = sherpaCtx;
  sherpaWanted = true;
  (async () => {
    let recognizer;
    try {
      recognizer = await ensureSherpaRecognizer(langKey);
    } catch {
      sherpaWanted = false;
      sherpaActive = false;
      startRecorderLoop(); // last hearing tier (server STT; dormant -> loud notice)
      return;
    }
    sherpaRecognizer = recognizer;
    if (!sherpaWanted) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      sherpaWanted = false;
      setVoiceNotice(
        e?.name === "NotFoundError"
          ? voiceLangNow === "en"
            ? "No microphone found."
            : "میکروفونی پیدا نشد."
          : voiceLangNow === "en"
            ? "Microphone permission denied — allow it in the browser, then toggle voice again."
            : "دسترسی میکروفون رد شد — در مرورگر اجازه بده و دوباره صوت را روشن کن.",
      );
      return;
    }
    if (!sherpaWanted || sherpaCtx !== myCtx) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    sherpaMediaStream = stream;
    sherpaActive = true;
    if (!sherpaCtx) {
      try {
        sherpaCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      } catch {
        sherpaCtx = null;
      }
    }
    if (!sherpaCtx) return;
    sherpaCtx.resume().catch(() => {});
    sherpaRecordRate = sherpaCtx.sampleRate;
    sherpaSourceNode = sherpaCtx.createMediaStreamSource(stream);
    sherpaProcessorNode = sherpaCtx.createScriptProcessor(4096, 1, 1);
    sherpaStreamObj = recognizer.createStream();
    const srStream = sherpaStreamObj;
    sherpaProcessorNode.onaudioprocess = (e) => {
      if (!sherpaWanted || voiceMuted) return;
      const samples = downsampleFloat(e.inputBuffer.getChannelData(0), sherpaRecordRate, 16000);
      srStream.acceptWaveform(16000, samples);
      while (recognizer.isReady(srStream)) recognizer.decode(srStream);
      const text = recognizer.getResult(srStream).text;
      if (recognizer.isEndpoint(srStream)) {
        if (text) {
          if (voiceKind === "chat") voiceChatSession.hearFinal(text);
          else voiceSession.hear({ text, final: true });
        }
        recognizer.reset(srStream);
      } else if (text) {
        if (voiceKind === "chat") voiceChatSession.hearPartial(text);
        else voiceSession.hear({ text, final: false });
      }
    };
    sherpaSourceNode.connect(sherpaProcessorNode);
    sherpaProcessorNode.connect(sherpaCtx.destination); // silent output; keeps the processor running
  })();
}

function stopSherpaLoop() {
  sherpaWanted = false;
  try {
    sherpaProcessorNode?.disconnect();
  } catch {}
  try {
    sherpaSourceNode?.disconnect();
  } catch {}
  sherpaProcessorNode = null;
  sherpaSourceNode = null;
  try {
    sherpaMediaStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  sherpaMediaStream = null;
  try {
    sherpaCtx?.close();
  } catch {}
  sherpaCtx = null;
  sherpaStreamObj = null;
}

const voiceSession = new VoiceSession({
  speak: speakAdapter,
  stopSpeak: stopSpeakAdapter,
  send: (text) => {
    if (currentBotId) postBotMessage(text, { source: "voice" });
    else sendMessage("prompt", text, { source: "voice" });
  },
  onState: paintVoiceBar,
});

// Realtime chat mode: sherpa en hearing, sentences spoken as the reply
// streams, talking over speech stops it and steers. No confirm loop.
const chatStreamerMain = new SentenceStreamer();
let chatPrimedMain = false;
const voiceChatSession = new VoiceChatSession({
  speak: (text, onend) => speakAdapter(text, onend),
  stopSpeak: () => stopSpeakAdapter(),
  send: (text, { steer } = {}) => {
    if (currentBotId) postBotMessage(text, { source: "voice" });
    else if (steer) sendMessage("steer", text, { source: "voice" });
    else sendMessage("prompt", text, { source: "voice" });
  },
  onState: (state, info) => paintVoiceBar(state, info),
  isBusy: () => !currentBotId && lastSnapshot?.status?.id === "working",
});

function lastAssistantText(messages) {
  const last = [...(messages || [])].reverse().find((m) => m.role === "assistant");
  if (!last) return { id: null, text: "" };
  const text = (last.blocks || [])
    .filter((b) => b.kind === "text")
    .map((b) => b.text || "")
    .join("\n");
  return { id: last.id, text };
}

function primeChatStreamer() {
  if (!lastSnapshot) return;
  const { id, text } = lastAssistantText(viewModel(lastSnapshot).messages);
  if (!id || !text) return;
  chatStreamerMain.reset(id);
  chatStreamerMain.push(id, text);
  chatStreamerMain.flush(); // discard: history is never spoken
  chatPrimedMain = true;
}

function feedChatStreamer(view) {
  const { id, text } = lastAssistantText(view.messages);
  if (!id || !text) return;
  if (!chatPrimedMain) {
    chatStreamerMain.reset(id);
    chatStreamerMain.push(id, text);
    chatStreamerMain.flush();
    chatPrimedMain = true;
    return;
  }
  for (const sentence of chatStreamerMain.push(id, text)) {
    const spoken = stripForSpeech(sentence);
    if (spoken) voiceChatSession.speakReply(spoken);
  }
}

function settleChatStreamer() {
  for (const sentence of chatStreamerMain.flush()) {
    const spoken = stripForSpeech(sentence);
    if (spoken) voiceChatSession.speakReply(spoken);
  }
  voiceChatSession.replyDone();
}

function speakCollected(items, nav) {
  const continued = voiceLangNow === "en" ? "continued on screen." : "ادامه در صفحه است.";
  const parts = items.map((i) => stripForSpeech(i.text, { continued })).filter(Boolean);
  if (!parts.length) return;
  const joined = parts.join(" ");
  nav.push(joined);
  voiceSession.speakReply(joined);
}
function primeMainSpoken() {
  if (!lastSnapshot) return;
  collectSpeakable(viewModel(lastSnapshot).messages, spokenKeysMain);
  mainSpokenPrimed = true;
}
function maybeSpeakMain(view) {
  if (!voiceEnabled) return;
  speakCollected(collectSpeakable(view.messages, spokenKeysMain), navMain);
}

function storedVoicePrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(VOICE_KEY) || "{}");
    return { on: !!raw.on, lang: raw.lang === "en" ? "en" : "fa", mode: raw.mode === "chat" ? "chat" : "dictation" };
  } catch {
    return { on: false, lang: "fa", mode: "dictation" };
  }
}
function persistVoicePrefs() {
  try {
    localStorage.setItem(VOICE_KEY, JSON.stringify({ on: voiceEnabled, lang: voiceLangNow, mode: voiceKind }));
  } catch {}
}
const activeVoiceState = () => (voiceKind === "chat" ? voiceChatSession.state : voiceSession.state);
/** A finished model download must not leave its progress notice stuck
 *  on the bar forever (voiceNotice wins over the state text). */
function clearDownloadNotice() {
  if (voiceNotice && (voiceNotice.includes("Downloading the on-device") || voiceNotice.includes("دانلود مدل"))) {
    voiceNotice = "";
    paintVoiceBar(activeVoiceState(), lastVoiceInfo);
  }
}
function postVoiceMode() {
  fetch("/api/voice-mode", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ on: voiceEnabled, lang: voiceLangNow }),
  }).catch(() => {});
}
function applyVoice(on) {
  voiceEnabled = on;
  voiceNotice = "";
  voiceMuted = false;
  voiceMuteBtn?.setAttribute("aria-pressed", "false");
  voiceToggleBtn?.setAttribute("aria-pressed", String(on));
  if (voiceBar) voiceBar.hidden = !on;
  if (voiceLangSelect) voiceLangSelect.value = voiceLangNow;
  if (on) {
    if (voiceKind === "chat") {
      voiceSession.disable();
      voiceChatSession.enable();
      primeChatStreamer();
    } else {
      voiceChatSession.disable();
      voiceSession.enable(voiceLangNow);
      primeMainSpoken();
    }
    // No missing-synthesis notice here: without speechSynthesis the
    // server voice speaks instead, and only a real failure (in
    // playBestTts) earns the captions notice.
    primeSpeechSynthesis(); // inside the toggle click: unlocks Android TTS gesture gate
    startRecognitionLoop();
    voiceEndBtn?.focus();
  } else {
    voiceSession.disable();
    voiceChatSession.disable();
    recorderMode = false; // next enable retries browser recognition first
    sherpaActive = false;
    stopRecognitionLoop();
  }
  persistVoicePrefs();
  postVoiceMode();
  paintVoiceBar(activeVoiceState(), {});
}
voiceToggleBtn?.addEventListener("click", () => applyVoice(!voiceEnabled));
voiceLangSelect?.addEventListener("change", () => {
  voiceLangNow = voiceLangSelect.value === "en" ? "en" : "fa";
  voiceSession.setLang(voiceLangNow);
  persistVoicePrefs();
  postVoiceMode();
  if (voiceEnabled) {
    const was = recognitionWanted || recorderMode;
    stopRecognitionLoop();
    if (was) startRecognitionLoop();
  }
  paintVoiceBar(activeVoiceState(), {});
});
voiceRepeatBtn?.addEventListener("click", () => {
  const t = activeNav().repeat();
  if (t) voiceSession.speakNow(t);
});
voicePrevBtn?.addEventListener("click", () => {
  const t = activeNav().prev();
  if (t) voiceSession.speakNow(t);
});
voiceNextBtn?.addEventListener("click", () => {
  const t = activeNav().next();
  if (t) voiceSession.speakNow(t);
});
document.getElementById("voice-stop")?.addEventListener("click", () => voiceSession.stopSpeakingNow());
document.getElementById("voice-send-draft")?.addEventListener("click", () => voiceSession.sendFromDraft());
document.getElementById("voice-discard-draft")?.addEventListener("click", () => voiceSession.discardDraft());
voiceEndBtn?.addEventListener("click", () => applyVoice(false));
voiceMuteBtn?.addEventListener("click", () => {
  voiceMuted = !voiceMuted;
  voiceMuteBtn.setAttribute("aria-pressed", String(voiceMuted));
  if (!voiceEnabled) return;
  if (voiceMuted) stopRecognitionLoop();
  else startRecognitionLoop();
  paintVoiceBar(activeVoiceState(), lastVoiceInfo);
});
function paintModeButtons() {
  voiceModeDictBtn?.setAttribute("aria-pressed", String(voiceKind !== "chat"));
  voiceModeChatBtn?.setAttribute("aria-pressed", String(voiceKind === "chat"));
}
function setVoiceKind(kind) {
  if (kind === voiceKind) return;
  voiceKind = kind;
  paintModeButtons();
  persistVoicePrefs();
  if (voiceEnabled) {
    applyVoice(false);
    applyVoice(true);
  } else {
    paintVoiceBar(activeVoiceState(), {});
  }
}
voiceModeDictBtn?.addEventListener("click", () => setVoiceKind("dictation"));
voiceModeChatBtn?.addEventListener("click", () => setVoiceKind("chat"));
function voiceFocusables() {
  return [...voiceBar.querySelectorAll("button:not([disabled]), select, [tabindex]")].filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  );
}
// Escape leaves voice mode — unless a dialog/settings above claims the
// key first (same yielding rule as the board drawer). Tab is trapped
// inside the overlay so focus never lands on the covered-up chat UI.
document.addEventListener(
  "keydown",
  (event) => {
    if (!voiceEnabled) return;
    if (event.key === "Escape" && voiceEnabled && !modalAboveDrawerOpen()) {
      event.stopPropagation();
      applyVoice(false);
      return;
    }
    if (event.key === "Tab") {
      const focusables = voiceFocusables();
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !voiceBar.contains(active))) {
        last.focus();
        event.preventDefault();
      } else if (!event.shiftKey && (active === last || !voiceBar.contains(active))) {
        first.focus();
        event.preventDefault();
      }
    }
  },
  true,
);

// Restore a previous voice preference (permission may need a fresh toggle
// click in some browsers — the bar's error notice says so).
{
  const prefs = storedVoicePrefs();
  voiceLangNow = prefs.lang;
  voiceKind = prefs.mode;
  paintModeButtons();
  if (prefs.on) applyVoice(true);
  else if (voiceLangSelect) voiceLangSelect.value = voiceLangNow;
}

// Sessions lists show the newest page by default — with hundreds of
// session files, rendering them all (and re-rendering every poll) is
// exactly what the user does not want. "show all" opts in, in a
// height-capped scrollbox.
const SESSION_PAGE_LIMIT = 25;
let mainSessionsExpanded = false;
let botSessionsExpanded = false;
let mainSessionSignature = "";

function sessionMoreRow(label, onClick) {
  const btn = el("button", "session-more", label);
  btn.type = "button";
  btn.addEventListener("click", onClick);
  const li = el("li", "session-more-row");
  li.append(btn);
  return li;
}

/**
 * Bot view swaps the main column: the bot's own chat replaces the director
 * chat, and the sidebar Sessions list shows this bot's sessions instead of
 * the director's. Switching back (general row / back button) restores both.
 */
function setBotView(bot) {
  voiceSession.stopSpeakingNow(); // switching views silences the previous view's speech
  spokenKeysBot.clear(); // spoken keys are per bot-view session; never suppress a fresh bot's replies
  navBot = new MessageNavigator();
  botSpokenPrimedGen = -1;
  botViewGeneration += 1;
  document.querySelector(".shell")?.classList.toggle("bot-mode", !!bot);
  document.getElementById("bot-view").hidden = !bot;
  document.getElementById("sessions-heading").textContent = bot ? `Sessions — ${bot.name}` : "Sessions";
  if (bot) document.getElementById("bot-view-title").textContent = `${bot.name} — ${bot.path}`;
  renderBotTabs();
}

/** Peer tabs between bots: general is one tab among equals, not a home to return to. */
function renderBotTabs() {
  const tabs = document.getElementById("bot-tabs");
  if (!tabs) return;
  tabs.replaceChildren();
  const entries = [
    ...(botsData.general ? [botsData.general] : []),
    ...(botsData.bots || []),
  ];
  for (const bot of entries) {
    const active = bot.general ? !currentBotId : bot.id === currentBotId;
    const tab = el("button", `bot-tab${active ? " active" : ""}`, bot.name);
    tab.type = "button";
    tab.title = bot.path;
    tab.addEventListener("click", () => (bot.general ? backToGeneral() : openBot(bot)));
    tabs.append(tab);
  }
}

function paintBotMessages(messages) {
  const logEl = document.getElementById("bot-main-log");
  const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
  const prevTop = logEl.scrollTop;
  const list = messages || [];
  if (
    optimisticBotText &&
    list.some(
      (m) => m.role === "user" && (m.blocks || []).some((b) => b.kind === "text" && b.text === optimisticBotText),
    )
  ) {
    optimisticBotText = null; // the server's bubble has replaced our optimistic one
  }
  logEl.replaceChildren();
  if (!list.length && !optimisticBotText) {
    logEl.append(el("div", "card-branch", "No messages yet — say hello below."));
    logEl.scrollTop = logEl.scrollHeight;
    return;
  }
  for (const message of list) {
    const view = messageView(message);
    const row = el("article", `message ${view.role} bot-msg${view.syntheticWake ? " wake" : ""}`);
    for (const block of view.blocks) {
      const node = paintBlock(block);
      if (node) row.append(node);
    }
    logEl.append(row);
  }
  // Voice: prime on first paint of a bot view (never speak its history),
  // then speak each new finished bot reply once.
  if (voiceEnabled && currentBotId) {
    if (botSpokenPrimedGen !== botViewGeneration) {
      collectSpeakable(list, spokenKeysBot);
      botSpokenPrimedGen = botViewGeneration;
    } else if (voiceKind === "chat") {
      const items = collectSpeakable(list, spokenKeysBot);
      for (const sentence of items.flatMap((i) => splitForSpeech(stripForSpeech(i.text)))) voiceChatSession.speakReply(sentence);
      if (items.length) voiceChatSession.replyDone();
    } else {
      speakCollected(collectSpeakable(list, spokenKeysBot), navBot);
    }
  }
  if (optimisticBotText) {
    const row = el("article", "message user bot-msg");
    row.append(el("div", "text", optimisticBotText));
    logEl.append(row);
  }
  // Poll paints must not yank a reader who scrolled up to re-read history.
  logEl.scrollTop = nearBottom ? logEl.scrollHeight : prevTop;
}

async function loadBotTranscript() {
  const id = currentBotId;
  const generation = botViewGeneration;
  const seq = ++botTranscriptSeq;
  if (!id) return;
  const response = await fetch(`/api/bots/${encodeURIComponent(id)}`).catch(() => null);
  if (!response || !response.ok || currentBotId !== id || generation !== botViewGeneration || seq !== botTranscriptSeq) return;
  const data = await response.json().catch(() => null);
  if (currentBotId !== id || generation !== botViewGeneration || seq !== botTranscriptSeq || !data) return;
  paintBotMessages(data.messages || []);
}

/** The bot's conversation files in the sidebar Sessions list, newest first. */
async function loadBotSessions(force = false) {
  const id = currentBotId;
  const generation = botViewGeneration;
  if (!id) return;
  const response = await fetch(
    `/api/bots/${encodeURIComponent(id)}/sessions?limit=${botSessionsExpanded ? 0 : SESSION_PAGE_LIMIT}`,
  ).catch(() => null);
  if (!response || !response.ok || currentBotId !== id || generation !== botViewGeneration) return;
  const data = await response.json().catch(() => null);
  if (currentBotId !== id || generation !== botViewGeneration || !data) return;
  const sessions = data.sessions || [];
  const total = data.total ?? sessions.length;
  const signature = `${botSessionsExpanded ? 1 : 0}:${total}:${sessions.map((s) => `${s.file}:${s.messages}:${s.mtime}`).join("|")}`;
  if (!force && signature === botSessionSignature) return;
  botSessionSignature = signature;
  sessionList.replaceChildren();
  if (!sessions.length) {
    sessionList.append(el("li", "card-empty", "no sessions yet — send a message to start one"));
    return;
  }
  const activeFile = currentBotSessionFile || sessions[0]?.file || null;
  for (const session of sessions) {
    const label = session.name || session.id || session.file;
    const when = session.mtime ? new Date(session.mtime).toLocaleString() : "";
    const item = el(
      "li",
      `session-row bot-session-row${session.file === activeFile ? " active" : ""}`,
      `${label} · ${session.messages} msgs${when ? ` · ${when}` : ""}`,
    );
    item.title = session.file;
    item.addEventListener("click", async () => {
      closeBoardDrawer(); // chosen from the drawer list: show the chat, not the list
      botViewGeneration += 1; // invalidate any in-flight transcript paint
      const res = await fetch(`/api/bots/${encodeURIComponent(id)}/sessions/switch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: session.file }),
      }).catch(() => null);
      if (currentBotId !== id) return;
      if (!res || !res.ok) {
        await loadBotTranscript(); // e.g. 409 busy: stay on the current conversation
        return;
      }
      const switched = await res.json().catch(() => null);
      if (switched?.cancelled) {
        await loadBotSessions(true); // pi stayed put: keep the current conversation active
        await loadBotTranscript();
        return;
      }
      currentBotSessionFile = session.file;
      if (switched) paintBotMessages(switched.messages || []);
      await loadBotTranscript(); // sequenced read beats any pre-switch poll still in flight
      await loadBotSessions(true);
      document.getElementById("bot-main-input").focus();
    });
    sessionList.append(item);
  }
  if (total > sessions.length) {
    sessionList.append(
      sessionMoreRow(`show all (${total} sessions)`, () => {
        botSessionsExpanded = true;
        loadBotSessions(true);
      }),
    );
  } else if (botSessionsExpanded && total > SESSION_PAGE_LIMIT) {
    sessionList.append(
      sessionMoreRow("show fewer", () => {
        botSessionsExpanded = false;
        loadBotSessions(true);
      }),
    );
  }
}

function backToGeneral() {
  closeBoardDrawer(); // chosen from the drawer list: show the chat, not the list
  currentBotId = null;
  currentBotSessionFile = null;
  botSessionSignature = "";
  botSessionsExpanded = false;
  optimisticBotText = null;
  rememberLastBot(null);
  setBotView(null);
  log.scrollTop = log.scrollHeight;
  input.focus();
  loadBots(); // refresh the active highlight
  loadSessions(); // restore the director's session list
}

async function openBot(bot) {
  closeBoardDrawer(); // chosen from the drawer list: show the chat, not the list
  currentBotId = bot.id;
  currentBotSessionFile = null; // default: the bot's newest conversation
  botSessionSignature = "";
  botSessionsExpanded = false;
  optimisticBotText = null;
  botCombo.editing = false;
  botCombo.query = "";
  botCombo.active = -1;
  botModelList.hidden = true;
  rememberLastBot(bot.id);
  setBotView(bot);
  await loadBotSessions(true);
  await loadBotTranscript();
  await loadBotOptions();
  await loadBots();
  document.getElementById("bot-main-input").focus();
}

// ---- bot model/thinking pickers -------------------------------------------
// The bot view mirrors the main chat composer: same catalog, same search
// semantics, but per-bot selection persisted server-side on the bot record.
const botModelInput = document.getElementById("bot-model-input");
const botModelList = document.getElementById("bot-model-list");
const botThinkingSelect = document.getElementById("bot-thinking-select");
let botModelData = { models: [], selection: null };
const botCombo = { editing: false, query: "", active: -1 };

const botCurrentModel = () => (botModelData.selection && botModelData.selection.model) || null;
const botModelLabel = (model) => `${model.name || model.id} · ${model.provider}`;
const botCurrentLabel = () => {
  const model = botCurrentModel();
  return model ? botModelLabel(model) : "";
};

function botComboItems() {
  return comboView(botModelData.models, botModelData.selection, botCombo.query, botCombo.active).items;
}

function paintBotCombo() {
  const view = comboView(botModelData.models, botModelData.selection, botCombo.query, botCombo.active);
  botModelList.replaceChildren();
  const count = el("li", "combo-count", `${view.count} / ${view.total}`);
  count.setAttribute("aria-hidden", "true");
  botModelList.append(count);
  view.items.forEach((item, index) => {
    const row = el("li", `combo-item${item.active ? " active" : ""}${item.current ? " current" : ""}`, item.label);
    row.id = `bot-model-option-${index}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(item.current));
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      chooseBotModel(item);
    });
    botModelList.append(row);
  });
  botModelList.hidden = false;
  botModelInput.setAttribute("aria-expanded", "true");
  if (botCombo.active >= 0) botModelInput.setAttribute("aria-activedescendant", `bot-model-option-${botCombo.active}`);
  else botModelInput.removeAttribute("aria-activedescendant");
  botModelList.querySelector(".active")?.scrollIntoView({ block: "nearest" });
}

function openBotCombo() {
  botCombo.editing = true;
  botCombo.query = "";
  botCombo.active = Math.max(0, botComboItems().findIndex((item) => item.current));
  botModelInput.select();
  paintBotCombo();
}

function closeBotCombo({ restore = true } = {}) {
  botCombo.editing = false;
  botCombo.query = "";
  botCombo.active = -1;
  botModelList.hidden = true;
  botModelInput.setAttribute("aria-expanded", "false");
  botModelInput.removeAttribute("aria-activedescendant");
  if (restore) botModelInput.value = botCurrentLabel();
}

async function chooseBotModel(item) {
  if (!item || !currentBotId) return;
  closeBotCombo({ restore: false });
  await postJson(`/api/bots/${encodeURIComponent(currentBotId)}/model`, { provider: item.provider, modelId: item.modelId });
  await loadBotOptions();
}

async function loadBotOptions() {
  const id = currentBotId;
  if (!id) return;
  const generation = botViewGeneration;
  const response = await fetch(`/api/bots/${encodeURIComponent(id)}/options`).catch(() => null);
  if (!response || !response.ok || currentBotId !== id || generation !== botViewGeneration) {
    if (currentBotId === id) {
      botModelInput.disabled = true;
      botThinkingSelect.disabled = true;
    }
    return;
  }
  const data = await response.json().catch(() => null);
  if (!data || currentBotId !== id || generation !== botViewGeneration) return;
  botModelData = { models: data.models || [], selection: data.selection || null };
  botModelInput.disabled = false;
  botThinkingSelect.disabled = false;
  if (!botCombo.editing) {
    botModelInput.value = botCurrentLabel();
    botModelList.hidden = true;
  }
  fillSelect(botThinkingSelect, thinkingOptions(data.levels, data.selection));
}

botModelInput.addEventListener("focus", openBotCombo);
botModelInput.addEventListener("input", () => {
  botCombo.editing = true;
  botCombo.query = botModelInput.value;
  botCombo.active = 0;
  paintBotCombo();
});
botModelInput.addEventListener("blur", () => closeBotCombo());
botModelInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeBotCombo();
    botModelInput.blur();
    return;
  }
  if (!botCombo.editing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const length = comboView(botModelData.models, botModelData.selection, botCombo.query, -1).count;
    botCombo.active = moveIndex(botCombo.active, event.key === "ArrowDown" ? 1 : -1, length);
    paintBotCombo();
  } else if (event.key === "Enter") {
    event.preventDefault();
    chooseBotModel(botComboItems()[botCombo.active]);
  }
});
botThinkingSelect.addEventListener("change", async () => {
  if (!currentBotId) return;
  if (!(await postJson(`/api/bots/${encodeURIComponent(currentBotId)}/thinking`, { level: botThinkingSelect.value }))) await loadBotOptions();
});

// Compact, don't restart: the conversation continues in place with its
// context summarized down to a few thousand tokens (same session file).
const botCompactBtn = document.getElementById("bot-compact");
botCompactBtn.addEventListener("click", async () => {
  const id = currentBotId;
  if (!id) return;
  if (!window.confirm("Compact this conversation? It will be summarized in place and continue — not started from zero.")) return;
  botViewGeneration += 1; // invalidate any in-flight transcript paint
  botCompactBtn.disabled = true; // one compaction at a time: no double-click duplicates
  try {
    const res = await fetch(`/api/bots/${encodeURIComponent(id)}/sessions/compact`, { method: "POST" }).catch(() => null);
    if (currentBotId !== id) return;
    if (!res || !res.ok) {
      await loadBotTranscript(); // e.g. 409 busy or a failed compact (its warning notice is in the transcript)
      return;
    }
    const data = await res.json().catch(() => null);
    if (data) paintBotMessages(data.messages || []);
    // A transcript poll that started before the compaction can still land
    // after this paint; a fresh sequenced read wins by seq.
    await loadBotTranscript();
    await loadBotSessions(true);
    document.getElementById("bot-main-input").focus();
  } finally {
    botCompactBtn.disabled = false;
  }
});

async function postBotMessage(message, { source } = {}) {
  const botInput = document.getElementById("bot-main-input");
  const btn = document.getElementById("bot-main-send");
  // Optimistic bubble: the send itself waits for the full reply server-side,
  // but the user must see their message (and then live progress) instantly.
  optimisticBotText = message;
  const logEl = document.getElementById("bot-main-log");
  logEl.querySelector(":scope > .card-branch")?.remove(); // drop the empty-state hint
  const optimisticRow = el("article", "message user bot-msg");
  optimisticRow.append(el("div", "text", message));
  logEl.append(optimisticRow);
  logEl.scrollTop = logEl.scrollHeight;
  btn.disabled = true;
  btn.textContent = "sending…";
  try {
    await fetch(`/api/bots/${encodeURIComponent(currentBotId)}/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(source ? { message, source } : { message }),
    }).catch(() => null);
    await loadBotTranscript();
    await loadBotSessions(true);
  } finally {
    btn.disabled = false;
    btn.textContent = "send";
    botInput.focus();
  }
}

document.getElementById("bot-main-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentBotId) return;
  const botInput = document.getElementById("bot-main-input");
  const message = botInput.value.trim();
  if (!message) return;
  botInput.value = "";
  await postBotMessage(message);
});

async function loadBots() {
  const list = document.getElementById("bot-list");
  const response = await fetch("/api/bots").catch(() => null);
  if (!response || !response.ok) return;
  const data = await response.json().catch(() => null);
  botsData = { general: (data && data.general) || null, bots: (data && data.bots) || [] };
  list.replaceChildren();
  const filterSelect = document.getElementById("board-filter");
  const signature = (data && data.bots ? data.bots.map((b) => b.id).join(",") : "");
  if (filterSelect.dataset.signature !== signature) {
    // rebuild only when the bot set changed — rebuilding every poll would
    // slam the dropdown shut under the user's finger
    const previous = filterSelect.value;
    filterSelect.replaceChildren(new Option("all bots", ""), new Option("general (main repo)", "__main"));
    for (const bot of (data && data.bots) || []) {
      filterSelect.append(new Option(bot.name, bot.id));
    }
    filterSelect.value = [...filterSelect.options].some((o) => o.value === previous) ? previous : "";
    filterSelect.dataset.signature = signature;
  }
  // Bots render as compact cards: avatar initial, name, one-line path and a
  // two-line-clamped identity — the full text lives in the title tooltip and
  // the bot chat header, not in a wall of text in the sidebar.
  const botRow = (bot, { general = false } = {}) => {
    const active = general ? !currentBotId : bot.id === currentBotId;
    const row = el("li", `bot-row${general ? " bot-row-general" : ""}${active ? " active" : ""}`);
    row.title = bot.path;
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    const top = el("div", "bot-row-top");
    top.append(
      el("span", "bot-avatar", (bot.name || "?").slice(0, 1).toUpperCase()),
      el("span", "bot-name", bot.name),
    );
    if (general) top.append(el("span", "chip chip-general", "main chat"));
    else if (active) top.append(el("span", "bot-live", "●"));
    row.append(top, el("div", "bot-path", bot.path));
    if (bot.identity) row.append(el("div", "bot-identity", bot.identity));
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        row.click();
      }
    });
    return row;
  };
  // The general bot heads the list: it is the main chat itself (director of
  // directors), so clicking it just returns to the main chat view.
  const general = data && data.general;
  if (general) {
    const row = botRow(general, { general: true });
    row.addEventListener("click", backToGeneral);
    list.append(row);
  }
  let specialists = 0;
  for (const bot of (data && data.bots) || []) {
    specialists += 1;
    const row = botRow(bot);
    row.addEventListener("click", () => openBot(bot));
    list.append(row);
  }
  if (!specialists) list.append(el("li", "card-empty", "no specialist bots yet — ask the director to add one"));
  renderBotTabs();
  // Specialists are often the primary workspace: reopen the last one on load.
  if (!restoredLastBot) {
    restoredLastBot = true;
    const wanted = storedLastBotId();
    const match = wanted && botsData.bots.find((b) => b.id === wanted);
    if (match && !currentBotId) void openBot(match);
  }
}

async function loadSessions() {
  if (currentBotId) {
    // A bot is open: the sidebar Sessions list belongs to it, not the director.
    await loadBotSessions();
    return;
  }
  const response = await fetch(`/api/sessions?limit=${mainSessionsExpanded ? 0 : SESSION_PAGE_LIMIT}`).catch(() => null);
  if (!response || !response.ok) return;
  const data = await response.json().catch(() => null);
  const sessions = (data && data.sessions) || [];
  const total = (data && data.total) ?? sessions.length;
  const signature = `${mainSessionsExpanded ? 1 : 0}:${total}:${sessions
    .map((s) => `${s.file}:${s.messages}:${s.mtime}`)
    .join("|")}:${currentSessionFile || ""}`;
  if (signature === mainSessionSignature) return; // unchanged: don't rebuild the list (600 rows!) every poll
  mainSessionSignature = signature;
  sessionList.replaceChildren();
  for (const session of sessions) {
    const item = el(
      "li",
      `session-row${session.file === currentSessionFile ? " active" : ""}`,
      `${session.name || session.id || session.file} · ${session.messages} msgs`,
    );
    item.title = session.file;
    item.addEventListener("click", async () => {
      closeBoardDrawer(); // chosen from the drawer list: show the chat, not the list
      await fetch("/api/sessions/switch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: session.file }),
      }).catch(() => null);
      await loadBoard();
    });
    sessionList.append(item);
  }
  if (!sessions.length) {
    sessionList.append(el("li", "card-empty", "no sessions"));
  } else if (total > sessions.length) {
    sessionList.append(
      sessionMoreRow(`show all (${total} sessions)`, () => {
        mainSessionsExpanded = true;
        mainSessionSignature = "";
        loadSessions();
      }),
    );
  } else if (mainSessionsExpanded && total > SESSION_PAGE_LIMIT) {
    sessionList.append(
      sessionMoreRow("show fewer", () => {
        mainSessionsExpanded = false;
        mainSessionSignature = "";
        loadSessions();
      }),
    );
  }
}

document.getElementById("board-filter").addEventListener("change", loadBoard);
loadBoard();
setInterval(() => {
  loadBoard();
  if (currentBotId) loadBotSessions();
  if (openCardId) refreshCardActivity();
}, 3000);
// Bot replies stream into the server-side transcript live; poll it at 1s
// while a bot is open so progress shows as it happens, not on completion.
setInterval(() => {
  if (currentBotId) loadBotTranscript();
}, 1000);

loadOptions();
