import test from "node:test";
import assert from "node:assert/strict";
import { blockView, filterModels, messageView, modelChoices, modelOptions, statusView, thinkingOptions, toolSummary, viewModel } from "../src/web/render.js";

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

test("a running tool says running, a finished one carries its duration", () => {
  const running = blockView({ kind: "tool", name: "bash", args: {}, status: "running", output: "" });
  assert.equal(running.statusLabel, "running…");
  assert.equal(running.open, false);
  const ok = blockView({ kind: "tool", name: "bash", args: {}, status: "ok", durationMs: 12, output: "x" });
  assert.equal(ok.statusLabel, "ok · 12ms");
  assert.equal(ok.output, "x");
  const failed = blockView({ kind: "tool", name: "bash", args: {}, status: "error", durationMs: 3, output: "boom" });
  assert.match(failed.statusLabel, /failed/);
  assert.equal(failed.open, true);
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

test("model options are provider-qualified and mark the selection", () => {
  const list = modelOptions(
    [
      { provider: "a", id: "m1", name: "M One" },
      { provider: "b", id: "m2" },
    ],
    { model: { provider: "b", id: "m2" } },
  );
  assert.deepEqual(list.map((option) => option.value), ["a/m1", "b/m2"]);
  assert.equal(list[0].label, "M One · a");
  assert.equal(list[0].selected, false);
  assert.equal(list[1].selected, true);
});

test("thinking options mark the current level", () => {
  const list = thinkingOptions(["off", "high"], { thinkingLevel: "high" });
  assert.deepEqual(list.map((option) => option.value), ["off", "high"]);
  assert.equal(list[1].selected, true);
  assert.equal(list[0].selected, false);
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
});
