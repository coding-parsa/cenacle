import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import directorExtension from "../src/extensions/director.js";

function setup(fetchImpl) {
  const tools = new Map();
  const commands = new Map();
  globalThis.fetch = fetchImpl;
  directorExtension({
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    on() {},
  });
  return { tools, commands };
}

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const textOf = (result) => result.content[0].text;

test("board tools are registered with the expected names", () => {
  const { tools } = setup(async () => jsonResponse(200, {}));
  for (const name of ["board_list_cards", "board_create_card", "board_run_card", "board_run_many", "bot_add", "bot_list", "bot_send"]) {
    assert.ok(tools.has(name), `missing tool ${name}`);
  }
});

test("before_agent_start appends the voice paragraph only when the flag file is on", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-flag-"));
  const file = path.join(dir, "voice-mode.json");
  const prev = process.env.CENACLE_VOICE_FILE;
  process.env.CENACLE_VOICE_FILE = file;
  try {
    const handlers = new Map();
    directorExtension({
      registerTool() {},
      registerCommand() {},
      on(event, fn) {
        handlers.set(event, fn);
      },
    });
    const fn = handlers.get("before_agent_start");
    assert.ok(fn, "before_agent_start handler registered");
    fs.writeFileSync(file, JSON.stringify({ on: false, lang: "fa" }));
    assert.equal(await fn({ systemPrompt: "BASE" }), undefined);
    fs.writeFileSync(file, JSON.stringify({ on: true, lang: "fa" }));
    const fa = await fn({ systemPrompt: "BASE" });
    assert.match(fa.systemPrompt, /^BASE/);
    assert.match(fa.systemPrompt, /حالت صوتی/);
    fs.writeFileSync(file, JSON.stringify({ on: true, lang: "en" }));
    assert.match((await fn({ systemPrompt: "BASE" })).systemPrompt, /Voice mode/);
    fs.writeFileSync(file, JSON.stringify({ on: true, lang: "fa" }));
    assert.equal(await fn({}), undefined); // no systemPrompt in event: never inject "undefined"
    fs.writeFileSync(file, "{corrupt");
    assert.equal(await fn({ systemPrompt: "BASE" }), undefined);
    fs.rmSync(file);
    assert.equal(await fn({ systemPrompt: "BASE" }), undefined);
  } finally {
    if (prev === undefined) delete process.env.CENACLE_VOICE_FILE;
    else process.env.CENACLE_VOICE_FILE = prev;
  }
});

test("audit tools are registered", () => {
  const { tools } = setup(async () => jsonResponse(200, { events: [] }));
  assert.ok(tools.has("audit_recent"), "missing audit_recent");
  assert.ok(tools.has("audit_search"), "missing audit_search");
});

test("audit_recent formats the newest events as one line each", async () => {
  const calls = [];
  const { tools } = setup(async (url) => {
    calls.push(String(url));
    return jsonResponse(200, {
      events: [
        { ts: 1700000000000, actor: "scheduler", type: "card_started", cardId: "t1" },
        { ts: 1699999999000, actor: "board", type: "card_created", cardId: "t1", title: "Fix login" },
      ],
    });
  });
  const text = textOf(await tools.get("audit_recent").execute("c1", { limit: 5 }));
  assert.match(calls[0], /\/api\/audit\?limit=5$/);
  assert.match(text, /card_started/);
  assert.match(text, /t1/);
  assert.ok(text.indexOf("card_started") < text.indexOf("card_created"), "newest first");
});

test("audit_search builds encoded filters and clamps the limit", async () => {
  const calls = [];
  const { tools } = setup(async (url) => {
    calls.push(String(url));
    return jsonResponse(200, { events: [] });
  });
  const text = textOf(await tools.get("audit_search").execute("c1", { q: "login bug", cardId: "t1", limit: 9999 }));
  assert.match(calls[0], /q=login\+bug/);
  assert.match(calls[0], /cardId=t1/);
  assert.match(calls[0], /limit=200/);
  assert.match(text, /no audit events/i);
});

test("audit tools degrade to an error result when the API is down", async () => {
  const { tools } = setup(async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.match(textOf(await tools.get("audit_recent").execute("c1", {})), /unavailable|ECONNREFUSED/);
});

test("create_card posts to the board API and returns the card id", async () => {
  const calls = [];
  const { tools } = setup(async (url, init) => {
    calls.push({ url: String(url), init });
    return jsonResponse(201, { card: { id: "t7", status: "queued" } });
  });
  const result = await tools.get("board_create_card").execute("c1", {
    title: "T",
    goal: "G",
    scope: ["a.txt"],
    tier: "fast",
  });
  assert.match(calls[0].url, /\/api\/board\/cards$/);
  assert.match(textOf(result), /t7/);
});

test("bot_list leads with the general bot, then specialists; general alone is not 'no bots'", async () => {
  const withBoth = setup(async () =>
    jsonResponse(200, {
      bots: [{ id: "b1", name: "alpha", path: "/tmp/alpha", identity: "keeper" }],
      general: { id: "__general", name: "general", path: "/opt/harness", identity: "director of directors" },
    }),
  );
  const both = textOf(await withBoth.tools.get("bot_list").execute("c1", {}));
  assert.match(both, /__general general @ \/opt\/harness/);
  assert.ok(both.indexOf("__general") < both.indexOf("alpha"), "general must come first");

  const generalOnly = setup(async () =>
    jsonResponse(200, { bots: [], general: { id: "__general", name: "general", path: "/opt/harness" } }),
  );
  const only = textOf(await generalOnly.tools.get("bot_list").execute("c1", {}));
  assert.match(only, /__general general/);
  assert.doesNotMatch(only, /No bots yet/);

  const none = setup(async () => jsonResponse(200, { bots: [] }));
  assert.match(textOf(await none.tools.get("bot_list").execute("c1", {})), /No bots yet/);
});

test("run_card reports a waiting card as queued (never a bare 'started') and forbids polling", async () => {
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) {
      return jsonResponse(202, { started: "t8", state: "waiting-deps", reason: "waiting for t7 to merge" });
    }
    throw new Error("must not poll");
  });
  const text = textOf(await tools.get("board_run_card").execute("c1", { id: "t8" }));
  assert.match(text, /queued/);
  assert.match(text, /t7/);
  assert.doesNotMatch(text, /started t8 — it runs/);
  assert.match(text, /Do NOT poll/);
});

test("run_card words a terminal disposition as already finished, not started", async () => {
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, { started: "t3", state: "terminal", status: "merged" });
    throw new Error("must not poll");
  });
  const text = textOf(await tools.get("board_run_card").execute("c1", { id: "t3" }));
  assert.match(text, /already merged/);
  assert.doesNotMatch(text, /started t3 — running/);
});

test("run_card returns started immediately and never polls", async () => {
  let polls = 0;
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, { started: "t1" });
    polls += 1;
    const statuses = ["running", "review", "merged"];
    return jsonResponse(200, { cards: [{ id: "t1", status: statuses[Math.min(polls - 1, 2)] }] });
  });
  const result = await tools.get("board_run_card").execute("c1", { id: "t1" });
  assert.match(textOf(result), /started t1/);
  assert.equal(polls, 0);
});

test("run_card failure arrives via wake later, the tool itself only starts", async () => {
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, { started: "t1" });
    return jsonResponse(200, { cards: [{ id: "t1", status: "failed", failReason: "boom" }] });
  });
  const result = await tools.get("board_run_card").execute("c1", { id: "t1" });
  assert.match(textOf(result), /started t1/);
});

test("a dead board API returns an error result instead of throwing", async () => {
  const { tools } = setup(async () => {
    throw new Error("ECONNREFUSED");
  });
  const listed = await tools.get("board_list_cards").execute("c1", {});
  assert.match(textOf(listed), /ECONNREFUSED|unavailable/i);
  const ran = await tools.get("board_run_card").execute("c1", { id: "t1" });
  assert.match(textOf(ran), /ECONNREFUSED|unavailable/i);
});

test("run_card never polls, so a dead board API mid-run cannot hang it", async () => {
  process.env.CENACLE_DIRECTOR_POLL_MS = "10";
  let calls = 0;
  const { tools } = setup(async (url) => {
    calls += 1;
    if (String(url).endsWith("/run")) return jsonResponse(202, { started: "t1" });
    throw new Error("ECONNREFUSED");
  });
  const result = await tools.get("board_run_card").execute("c1", { id: "t1" });
  assert.match(textOf(result), /started t1/);
  assert.equal(calls, 1); // only the /run POST, never a poll
});

test("run_many starts all cards and returns immediately", async () => {
  const started = [];
  let polls = 0;
  const { tools } = setup(async (url, init) => {
    const u = String(url);
    if (u.endsWith("/run")) {
      started.push(u.match(/cards\/([^/]+)\/run/)[1]);
      return jsonResponse(202, {});
    }
    polls += 1;
    const status = polls < 2 ? "running" : "merged";
    return jsonResponse(200, {
      cards: [
        { id: "t1", title: "One", tier: "fast", status, scope: [] },
        { id: "t2", title: "Two", tier: "fast", status, scope: [] },
      ],
    });
  });
  process.env.CENACLE_DIRECTOR_POLL_MS = "5";
  const result = await tools.get("board_run_many").execute("c1", { ids: ["t1", "t2"] });
  assert.deepEqual(started.sort(), ["t1", "t2"]);
  assert.match(textOf(result), /started t1/);
  assert.match(textOf(result), /started t2/);
  assert.equal(polls, 0);
});

test("run_many with no ids answers immediately instead of polling", async () => {
  const { tools } = setup(async () => jsonResponse(200, { cards: [] }));
  const result = await tools.get("board_run_many").execute("c1", { ids: [] });
  assert.match(textOf(result), /no card ids/i);
});

test("create_card stamps the bot identity from the environment when present", async () => {
  process.env.CENACLE_BOT_ID = "b7";
  const bodies = [];
  const { tools } = setup(async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return jsonResponse(201, { card: { id: "t5", status: "queued" } });
  });
  await tools.get("board_create_card").execute("c1", { title: "T", goal: "G", scope: ["a.txt"] });
  assert.equal(bodies[0].botId, "b7");
  delete process.env.CENACLE_BOT_ID;
});

test("run_many treats a card that never appears as refused, not a 15-minute wait", async () => {
  process.env.CENACLE_DIRECTOR_POLL_MS = "5";
  process.env.CENACLE_DIRECTOR_TIMEOUT_MS = "30000";
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, { started: "t9" });
    return jsonResponse(200, { cards: [] });
  });
  const startedAt = Date.now();
  const result = await tools.get("board_run_many").execute("c1", { ids: ["t9"] });
  assert.ok(Date.now() - startedAt < 5000, "should stop polling for a missing card");
  assert.match(textOf(result), /t9/);
});

test("run_card with wait=false starts and returns immediately, no polling", async () => {
  let polls = 0;
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, { started: "t1" });
    polls += 1;
    return jsonResponse(200, { cards: [{ id: "t1", status: "running" }] });
  });
  const result = await tools.get("board_run_card").execute("c1", { id: "t1", wait: false });
  assert.match(textOf(result), /started t1/);
  assert.equal(polls, 0);
});

test("run_many with wait=false starts all and returns without polling", async () => {
  let polls = 0;
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, {});
    polls += 1;
    return jsonResponse(200, { cards: [] });
  });
  const result = await tools.get("board_run_many").execute("c1", { ids: ["t1", "t2"], wait: false });
  assert.match(textOf(result), /started t1/);
  assert.equal(polls, 0);
});

test("run_card without an explicit wait does NOT block the turn (fire-and-forget default)", async () => {
  let polls = 0;
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, { started: "t1" });
    polls += 1;
    return jsonResponse(200, { cards: [{ id: "t1", status: "running" }] });
  });
  const startedAt = Date.now();
  const result = await tools.get("board_run_card").execute("c1", { id: "t1" });
  assert.ok(Date.now() - startedAt < 3000, "default run must return immediately");
  assert.match(textOf(result), /started t1/);
  assert.equal(polls, 0);
});

test("run_many without an explicit wait does NOT block the turn either", async () => {
  let polls = 0;
  const { tools } = setup(async (url) => {
    if (String(url).endsWith("/run")) return jsonResponse(202, {});
    polls += 1;
    return jsonResponse(200, { cards: [] });
  });
  const result = await tools.get("board_run_many").execute("c1", { ids: ["t1", "t2"] });
  assert.match(textOf(result), /started t1/);
  assert.equal(polls, 0);
});

test("a missing card is an error result, not a throw", async () => {
  const { tools } = setup(async () => jsonResponse(404, { error: "card not found: t9" }));
  const result = await tools.get("board_run_card").execute("c1", { id: "t9" });
  assert.match(textOf(result), /not found/);
});
