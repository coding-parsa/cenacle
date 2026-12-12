import test from "node:test";
import assert from "node:assert/strict";
import selfExtension from "../src/extensions/self.js";

function setup(fetchImpl) {
  const tools = new Map();
  globalThis.fetch = fetchImpl;
  selfExtension({
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    on() {},
  });
  return tools;
}

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const textOf = (result) => result.content[0].text;

test("self tools are registered", () => {
  const tools = setup(async () => jsonResponse(200, {}));
  assert.ok(tools.has("self_status"));
  assert.ok(tools.has("self_ui_snapshot"));
});

test("self_status reports live hardware and harness state", async () => {
  const tools = setup(async (url) => {
    const u = String(url);
    if (u.endsWith("/api/state")) {
      return jsonResponse(200, {
        status: "idle",
        stats: { contextTokens: 5000, contextWindow: 100000, percent: 5, cost: 0.1 },
        selection: { model: { provider: "router", id: "auto" } },
        queue: { steering: [], followUp: [] },
        compactionThresholdTokens: 240000,
      });
    }
    if (u.endsWith("/api/board")) {
      return jsonResponse(200, {
        cards: [
          { id: "t1", status: "merged" },
          { id: "t2", status: "running" },
          { id: "t3", status: "blocked" },
        ],
      });
    }
    if (u.endsWith("/api/bots")) return jsonResponse(200, { bots: [{ id: "b1", name: "alpha" }] });
    if (u.endsWith("/api/sessions")) return jsonResponse(200, { sessions: [{ id: "s1" }, { id: "s2" }] });
    return jsonResponse(404, {});
  });
  const out = textOf(await tools.get("self_status").execute("c1", {}));
  assert.match(out, /cpu/);
  assert.match(out, /memory/i);
  assert.match(out, /disk/i);
  assert.match(out, /board: 1 blocked, 1 merged, 1 running/);
  assert.match(out, /bots: 1/);
  assert.match(out, /sessions: 2/);
  assert.match(out, /model router\/auto/);
});

test("self_ui_snapshot mirrors what the user sees, board and sessions included", async () => {
  const tools = setup(async (url) => {
    const u = String(url);
    if (u.endsWith("/api/state")) return jsonResponse(200, { status: "working", messages: [{}, {}], queue: { steering: ["s"], followUp: [] } });
    if (u.endsWith("/api/board")) return jsonResponse(200, { cards: [{ id: "t1", title: "Card", status: "queued", tier: "fast" }] });
    if (u.endsWith("/api/bots")) return jsonResponse(200, { bots: [] });
    if (u.endsNextWith?.("/api/sessions")) return jsonResponse(200, { sessions: [] });
    if (u.endsWith("/api/sessions")) return jsonResponse(200, { sessions: [] });
    return jsonResponse(404, {});
  });
  const out = textOf(await tools.get("self_ui_snapshot").execute("c1", {}));
  assert.match(out, /working/);
  assert.match(out, /t1/);
});

test("self_ui_snapshot surfaces error notices from beyond the last few messages", async () => {
  const tools = setup(async (url) => {
    const u = String(url);
    if (u.endsWith("/api/state")) {
      return jsonResponse(200, {
        status: "idle",
        messages: [
          { role: "user", blocks: [{ kind: "text", text: "hi" }] },
          { role: "system", blocks: [{ kind: "notice", level: "error", text: "provider exploded (400)" }] },
          { role: "assistant", blocks: [{ kind: "text", text: "working on it" }] },
          { role: "user", blocks: [{ kind: "text", text: "again" }] },
          { role: "assistant", blocks: [{ kind: "text", text: "more" }] },
          { role: "user", blocks: [{ kind: "text", text: "این ارور ها چی بود؟" }] },
        ],
        queue: { steering: [], followUp: [] },
      });
    }
    if (u.endsWith("/api/board")) return jsonResponse(200, { cards: [] });
    if (u.endsWith("/api/bots")) return jsonResponse(200, { bots: [] });
    if (u.endsWith("/api/sessions")) return jsonResponse(200, { sessions: [] });
    return jsonResponse(404, {});
  });
  const out = textOf(await tools.get("self_ui_snapshot").execute("c1", {}));
  assert.match(out, /\[error\] provider exploded \(400\)/);
});

test("self_status survives a dead harness API by reporting hardware anyway", async () => {
  const tools = setup(async () => {
    throw new Error("ECONNREFUSED");
  });
  const out = textOf(await tools.get("self_status").execute("c1", {}));
  assert.match(out, /cpu/);
  assert.match(out, /unavailable/i);
});
