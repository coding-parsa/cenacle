import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { blockView, boardView, comboView, escapeHtml, filterModels, fmtElapsed, fmtTokens, isBoardWakeText, isInternalTool, mdHtml, messageView, modelChoices, moveIndex, partitionCards, queueView, statsView, statusView, thinkingOptions, toolSummary, viewModel } from "../src/web/render.js";

test("fmtTokens compacts big counts", () => {
  assert.equal(fmtTokens(950), "950");
  assert.equal(fmtTokens(182000), "182k");
  assert.equal(fmtTokens(1500000), "1.5M");
  assert.equal(fmtTokens(null), "—");
});

const WAKE_TEXT = `[board update]\nt1 "Fix login" is now merged\nDecide the next step`;

test("isBoardWakeText recognizes synthetic board wakes, not lookalike user text", () => {
  assert.equal(isBoardWakeText(WAKE_TEXT), true);
  assert.equal(isBoardWakeText("[board update] hello, what does this mean?"), false);
  assert.equal(isBoardWakeText("please fix the login bug"), false);
  assert.equal(isBoardWakeText(""), false);
  assert.equal(isBoardWakeText(null), false);
});

test("messageView flags a lone board-wake user message as syntheticWake only", () => {
  const wake = messageView({ id: "m1", role: "user", blocks: [{ kind: "text", text: WAKE_TEXT }] });
  assert.equal(wake.syntheticWake, true);
  const human = messageView({ id: "m2", role: "user", blocks: [{ kind: "text", text: "hello" }] });
  assert.equal(human.syntheticWake, false);
  const assistant = messageView({ id: "m3", role: "assistant", blocks: [{ kind: "text", text: WAKE_TEXT }] });
  assert.equal(assistant.syntheticWake, false);
  const mixed = messageView({
    id: "m4",
    role: "user",
    blocks: [{ kind: "text", text: WAKE_TEXT }, { kind: "text", text: "and this too" }],
  });
  assert.equal(mixed.syntheticWake, false);
});

test("blockView marks harness-internal tools so clean mode can hide their rows", () => {
  for (const name of ["board_create_card", "board_run_many", "bot_send", "bot_list", "docs_read", "self_status", "audit_recent", "audit_search"]) {
    assert.equal(isInternalTool(name), true, name);
  }
  for (const name of ["bash", "read", "edit", "write", ""]) {
    assert.equal(isInternalTool(name), false, name);
  }
  const view = blockView({ kind: "tool", name: "board_list_cards", args: {}, status: "ok", output: "t1" });
  assert.equal(view.internal, true);
  const bash = blockView({ kind: "tool", name: "bash", args: { command: "ls" }, status: "ok", output: "" });
  assert.equal(bash.internal, false);
});

test("calm-chat wiring: details toggle, wake/internal hiding, audit drawer present", () => {
  const read = (p) => fs.readFileSync(new URL(`../src/web/${p}`, import.meta.url), "utf8");
  const html = read("index.html");
  const app = read("app.js");
  const css = read("style.css");
  assert.match(html, /id="details-toggle"/);
  assert.match(html, /id="audit-drawer"/);
  assert.match(html, /id="audit-show"/);
  assert.match(app, /cenacle:chatDetails/);
  assert.match(app, /show-details/);
  assert.match(app, /\/api\/audit\?limit=50/);
  assert.match(css, /body:not\(.show-details\) \.message\.wake/);
  assert.match(css, /\.tool\.internal:not\(\.error\)/);
});

test("stats view labels context, percent and cost, and flags over-threshold", () => {
  const stats = { contextTokens: 182000, contextWindow: 200000, percent: 91, cost: 0.42 };
  assert.equal(statsView(stats, null).label, "182k/200k · 91% · $0.42");
  assert.equal(statsView(stats, null).over, false);
  assert.equal(statsView(stats, 100000).over, true);
  assert.deepEqual(statsView(null, 100), { label: "", over: false });
  assert.equal(statsView({ contextTokens: null, contextWindow: 1000, percent: null, cost: 0 }, null).label, "—/1k · $0.00");
});

test("boardView projects cards with runnability and failure text", () => {
  const view = boardView([
    { id: "t1", title: "A", tier: "fast", status: "queued", scope: ["a.txt", "src/"], branch: null, failReason: null },
    { id: "t2", title: "B", tier: "strong", status: "failed", scope: ["b.txt"], branch: "task/t2", failReason: "no commits", type: "task" },
  ]);
  assert.equal(view.length, 2);
  assert.equal(view[0].runnable, true);
  assert.equal(view[0].scopeLabel, "a.txt, src/");
  assert.equal(view[1].runnable, false);
  assert.equal(view[1].requeueable, true);
  assert.equal(view[0].requeueable, false);
  assert.equal(view[1].failReason, "no commits");
  const metered = boardView([
    { id: "t9", title: "M", tier: "fast", status: "merged", scope: [], usage: { total: 1500, cost: 0.42 } },
  ]);
  assert.equal(metered[0].usageLabel, "1.5M tok · $0.42".replace("1.5M", "2k"));
  assert.equal(view[0].usageLabel, "");
  assert.deepEqual(boardView(undefined), []);
});

test("boardView labels worker turns and tools from card activity, tolerating junk", () => {
  const base = { id: "t1", title: "A", tier: "fast", status: "running", scope: [] };
  const [watched] = boardView([{ ...base, activity: { turns: 12, tools: 34, sessions: 1 } }]);
  assert.equal(watched.activityLabel, "12 turns · 34 tools");
  assert.equal(watched.hasActivity, true);
  const [one] = boardView([{ ...base, activity: { turns: 1, tools: 1, sessions: 1 } }]);
  assert.equal(one.activityLabel, "1 turn · 1 tool");
  const [noTools] = boardView([{ ...base, activity: { turns: 3, tools: 0, sessions: 1 } }]);
  assert.equal(noTools.activityLabel, "3 turns");
  const [started] = boardView([{ ...base, activity: { turns: 0, tools: 0, sessions: 1 } }]);
  assert.equal(started.activityLabel, "");
  assert.equal(started.hasActivity, true); // a session exists to look at even before turn one ends
  const [fresh] = boardView([{ ...base }]);
  assert.equal(fresh.activityLabel, "");
  assert.equal(fresh.hasActivity, false);
  const [junk] = boardView([{ ...base, activity: { turns: "many", tools: -5 } }]);
  assert.equal(junk.activityLabel, "");
  assert.equal(junk.hasActivity, true);
  assert.equal(boardView([{ ...base, activity: null }])[0].hasActivity, false);
});

test("boardView lists the exact models that ran, comma-separated in order", () => {
  const base = { id: "t1", title: "A", tier: "fast", status: "running", scope: [] };
  const [one] = boardView([{ ...base, models: ["opencode-go/muse-ember-1.1-free"] }]);
  assert.equal(one.modelsLabel, "opencode-go/muse-ember-1.1-free");
  const [many] = boardView([
    { ...base, models: ["opencode-go/muse-ember-1.1-free", "opencode-go/subq-savant-1.4-free", "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"] },
  ]);
  assert.equal(
    many.modelsLabel,
    "opencode-go/muse-ember-1.1-free, opencode-go/subq-savant-1.4-free, openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
  );
  assert.equal(boardView([{ ...base, models: [] }])[0].modelsLabel, "");
  assert.equal(boardView([{ ...base }])[0].modelsLabel, "");
  assert.equal(boardView([{ ...base, models: "not-an-array" }])[0].modelsLabel, "");
  assert.equal(boardView([{ ...base, models: ["ok/m1", 42, null, "", "ok/m2"] }])[0].modelsLabel, "ok/m1, ok/m2");
  assert.equal(boardView([{ ...base, models: ["  ok/m1  ", "   ", "ok/m2"] }])[0].modelsLabel, "ok/m1, ok/m2");
});

test("partitionCards keeps queued/running/review visible and sends the rest to history", () => {
  const rows = [
    { id: "t1", status: "merged" },
    { id: "t2", status: "running" },
    { id: "t3", status: "failed" },
    { id: "t4", status: "queued" },
    { id: "t5", status: "blocked" },
    { id: "t6", status: "review" },
    { id: "t7", status: "something-else" },
  ];
  const { active, history } = partitionCards(rows);
  assert.deepEqual(active.map((r) => r.id), ["t2", "t4", "t6"]);
  assert.deepEqual(history.map((r) => r.id), ["t1", "t3", "t5", "t7"]);
  assert.deepEqual(partitionCards([]), { active: [], history: [] });
  assert.deepEqual(partitionCards(undefined), { active: [], history: [] });
  const junk = partitionCards([null, undefined, { id: "t8", status: "running" }, "trash"]);
  assert.deepEqual(junk.active.map((r) => r.id), ["t8"]);
  assert.deepEqual(junk.history, []);
});

test("mdHtml renders headings, emphasis, code, lists and safe links", () => {
  const html = mdHtml("# Title\n\nSome **bold** and `code` and [docs](https://example.com/x)\n\n- one\n- two\n\n```js\nconst x = 1 < 2;\n```");
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/x"[^>]*>docs<\/a>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<pre><code>const x = 1 &lt; 2;/);
});

test("mdHtml never emits raw html or unsafe links", () => {
  const html = mdHtml('<script>alert(1)</script> [x](javascript:alert(1)) <img src=x onerror=alert(2)>');
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes('href="javascript')); // stays inert literal text
  assert.match(html, /&lt;script&gt;/);
  assert.equal(escapeHtml('<a href="x">&'), "&lt;a href=&quot;x&quot;&gt;&amp;");
});

test("only assistant text blocks carry rendered html", () => {
  const assistant = messageView({ id: "m", role: "assistant", blocks: [{ kind: "text", text: "**b**", done: true }] });
  assert.match(assistant.blocks[0].html, /<strong>b<\/strong>/);
  const user = messageView({ id: "m", role: "user", blocks: [{ kind: "text", text: "**b**", done: true }] });
  assert.equal(user.blocks[0].html, undefined);
});

test("status view names the three states", () => {
  assert.equal(statusView("idle").label, "idle");
  assert.equal(statusView("working").label, "working…");
  assert.equal(statusView("error").tone, "error");
});

test("tool summary prefers the real command, then a path, then json", () => {
  assert.equal(toolSummary("bash", { command: "npm test\nmore" }), "npm test");
  assert.equal(toolSummary("read", { path: "server/index.js" }), "server/index.js");
  assert.equal(toolSummary("weird", { a: 1 }), '{"a":1}');
  assert.equal(toolSummary("weird", {}), "");
});

test("fmtElapsed formats seconds and minutes", () => {
  assert.equal(fmtElapsed(0), "0s");
  assert.equal(fmtElapsed(9500), "9s");
  assert.equal(fmtElapsed(65000), "1m05s");
  assert.equal(fmtElapsed(-5), "0s");
});

test("a running tool says running, a finished one carries its duration", () => {
  const running = blockView({ kind: "tool", name: "bash", args: {}, status: "running", output: "" }, 1000);
  assert.equal(running.statusLabel, "running…");
  const ticking = blockView(
    { kind: "tool", name: "bash", args: {}, status: "running", output: "", startedAt: 1000 },
    13000,
  );
  assert.equal(ticking.statusLabel, "running… 12s");
  assert.equal(running.open, false);
  const ok = blockView({ kind: "tool", name: "bash", args: {}, status: "ok", durationMs: 12, output: "x" });
  assert.equal(ok.statusLabel, "ok · 12ms");
  assert.equal(ok.output, "x");
  const failed = blockView({ kind: "tool", name: "bash", args: {}, status: "error", durationMs: 3, output: "boom" });
  assert.match(failed.statusLabel, /failed/);
  assert.equal(failed.open, true);
});

test("a retry re-send renders truncated, never as a fresh user bubble", () => {
  const long = blockView({ kind: "retry", text: "x".repeat(300) });
  assert.equal(long.kind, "retry");
  assert.ok(long.text.length < 300);
  assert.match(long.text, /…$/);
  assert.equal(blockView({ kind: "retry", text: "do it" }).text, "do it");
});

test("a steer block renders as its own kind", () => {
  assert.deepEqual(blockView({ kind: "steer", text: "turn left" }), { kind: "steer", text: "turn left" });
});

test("thinking is labelled by whether it is done", () => {
  assert.equal(blockView({ kind: "thinking", text: "x", done: false }).label, "thinking…");
  assert.equal(blockView({ kind: "thinking", text: "x", done: true }).label, "thinking");
});

test("text and notice blocks keep their content", () => {
  assert.deepEqual(blockView({ kind: "text", text: "hi", done: true }), { kind: "text", text: "hi", done: true });
  assert.deepEqual(blockView({ kind: "notice", level: "error", text: "bad" }), {
    kind: "notice",
    level: "error",
    text: "bad",
  });
});

test("a message maps its blocks and keeps role and id", () => {
  const view = messageView({
    id: "m1",
    role: "assistant",
    blocks: [{ kind: "text", text: "a", done: true }, { kind: "thinking", text: "t", done: true }],
  });
  assert.equal(view.id, "m1");
  assert.equal(view.role, "assistant");
  assert.deepEqual(view.blocks.map((b) => b.kind), ["text", "thinking"]);
});

test("filterModels matches id, provider and name, case-insensitively", () => {
  const models = [
    { provider: "opencode-go", id: "subq-savant", name: "SubQ Savant" },
    { provider: "openrouter", id: "nemotron", name: "Nemotron Ultra" },
    { provider: "opencode-go", id: "glm-flash", name: "GLM Flash" },
  ];
  assert.equal(filterModels(models, "").length, 3);
  assert.deepEqual(filterModels(models, "SUBQ").map((m) => m.id), ["subq-savant"]);
  assert.deepEqual(filterModels(models, "openrouter").map((m) => m.id), ["nemotron"]);
  assert.deepEqual(filterModels(models, "ultra").map((m) => m.id), ["nemotron"]);
  assert.deepEqual(filterModels(models, "nope"), []);
});

test("modelChoices keeps the current model visible even when filtered out", () => {
  const models = [
    { provider: "a", id: "current" },
    { provider: "b", id: "other" },
  ];
  const selection = { model: { provider: "a", id: "current" } };
  assert.deepEqual(modelChoices(models, selection, "other").map((m) => m.id), ["current", "other"]);
  assert.deepEqual(modelChoices(models, selection, "current").map((m) => m.id), ["current"]);
  assert.deepEqual(modelChoices(models, selection, "zzz").map((m) => m.id), ["current"]);
});

test("comboView marks the count, the active row and the current model", () => {
  const models = [
    { provider: "a", id: "m1", name: "M One" },
    { provider: "b", id: "m2" },
  ];
  const view = comboView(models, { model: { provider: "b", id: "m2" } }, "", 0);
  assert.equal(view.count, 2);
  assert.equal(view.total, 2);
  assert.equal(view.items[0].active, true);
  assert.equal(view.items[0].label, "M One · a");
  assert.equal(view.items[1].current, true);
  assert.equal(view.items[1].active, false);
});

test("comboView filters but never hides the current model", () => {
  const models = [
    { provider: "a", id: "current" },
    { provider: "b", id: "other" },
  ];
  const selection = { model: { provider: "a", id: "current" } };
  const view = comboView(models, selection, "other", 1);
  assert.deepEqual(view.items.map((item) => item.modelId), ["current", "other"]);
  assert.equal(view.items[1].active, true);
});

test("moveIndex wraps in both directions and handles an empty list", () => {
  assert.equal(moveIndex(-1, 1, 3), 0);
  assert.equal(moveIndex(0, -1, 3), 2);
  assert.equal(moveIndex(2, 1, 3), 0);
  assert.equal(moveIndex(0, 1, 0), -1);
});

test("thinking options mark the current level", () => {
  const list = thinkingOptions(["off", "high"], { thinkingLevel: "high" });
  assert.deepEqual(list.map((option) => option.value), ["off", "high"]);
  assert.equal(list[1].selected, true);
  assert.equal(list[0].selected, false);
});

test("queueView lists steering then follow-ups with their kinds", () => {
  assert.deepEqual(queueView({ steering: ["a"], followUp: ["b", "c"] }), [
    { kind: "steer", text: "a" },
    { kind: "followUp", text: "b" },
    { kind: "followUp", text: "c" },
  ]);
  assert.deepEqual(queueView({ steering: [], followUp: [] }), []);
  assert.deepEqual(queueView(undefined), []);
});

test("the whole view model counts the queue", () => {
  const view = viewModel({
    status: "working",
    messages: [{ id: "m1", role: "user", blocks: [{ kind: "text", text: "hi", done: true }] }],
    queue: { steering: ["a"], followUp: ["b", "c"] },
  });
  assert.equal(view.status.label, "working…");
  assert.equal(view.messages.length, 1);
  assert.equal(view.queued, 3);
  assert.deepEqual(view.stats, { label: "", over: false });
  const rich = viewModel({
    status: "idle",
    messages: [],
    queue: { steering: [], followUp: [] },
    stats: { contextTokens: 300000, contextWindow: 400000, percent: 75, cost: 1 },
    compactionThresholdTokens: 240000,
  });
  assert.equal(rich.stats.label, "300k/400k · 75% · $1.00");
  assert.equal(rich.stats.over, true);
  assert.deepEqual(
    viewModel({
      status: "working",
      messages: [],
      queue: { steering: ["s"], followUp: ["f1", "f2"] },
    }).queueItems,
    [
      { kind: "steer", text: "s" },
      { kind: "followUp", text: "f1" },
      { kind: "followUp", text: "f2" },
    ],
  );
});
