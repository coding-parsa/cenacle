// HttpServer: the only door into the app. It speaks REST + SSE to the browser
// and calls the ChatService use cases; it owns no chat logic of its own.

import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { PromptRejected } from "../app/chat-service.js";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function methodNotAllowed(res, allowed) {
  res.setHeader("allow", allowed);
  sendJson(res, 405, { error: "method not allowed" });
}

/** Read a raw body, refusing anything over the limit. */
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (overflow) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

/** Read and parse a JSON body, refusing anything over the limit. */
async function readJson(req, limit) {
  const buf = await readRawBody(req, limit);
  try {
    return JSON.parse(buf.toString("utf8") || "{}");
  } catch {
    throw Object.assign(new Error("invalid json"), { status: 400 });
  }
}

/** Serve one file from webRoot; anything resolving outside it is not found. */
async function serveStatic(res, root, pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { error: "bad path" });
    return;
  }
  if (relative === "/") relative = "/index.html";
  const base = path.resolve(root);
  const file = path.resolve(base, `.${relative}`);
  if (file !== base && !file.startsWith(`${base}${path.sep}`)) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  try {
    const data = await fs.promises.readFile(file);
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)] || "application/octet-stream",
      "content-length": data.length,
      "cache-control": "no-cache",
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "not found" });
  }
}

export function createHttpServer({
  service,
  webRoot,
  host = "127.0.0.1",
  port = 5190,
  bodyLimit = 1024 * 1024,
  keepAliveMs = 25_000,
  board = null,
  runner = null,
  bots = null,
  onPublishCard = null,
  onCardActivity = null,
  onSessionReset = null,
  getBaseSha = async () => null,
  audit = null,
  scheduler = null,
  voiceMode = null,
  ttsSpeak = null,
  sttTranscribe = null,
}) {
  const clients = new Set();

  function events(req, res) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const write = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    write("snapshot", service.snapshot());
    let pendingState = null;
    const off = service.subscribe((event) => {
      write("domain", event);
      if (pendingState) return;
      pendingState = setTimeout(() => {
        pendingState = null;
        write("state", service.snapshot());
      }, 40);
      pendingState.unref?.();
    });
    const ping = setInterval(() => res.write(": ping\n\n"), keepAliveMs);
    ping.unref?.();
    clients.add(res);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      if (pendingState) clearTimeout(pendingState);
      off();
      clients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const { pathname } = url;
    // Session lists are paged (?limit=N, 0 = all, default 25): with hundreds
    // of session files, neither the server nor the sidebar should chew all.
    const parseLimit = () => {
      const raw = url.searchParams.get("limit");
      if (raw === null) return 25;
      return /^\d+$/.test(raw) ? Number(raw) : null;
    };
    const pageResponse = (result) => {
      const sessions = Array.isArray(result) ? result : result?.sessions || [];
      return { sessions, total: Array.isArray(result) ? sessions.length : result?.total ?? sessions.length };
    };

    if (pathname === "/api/health") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      return sendJson(res, 200, { ok: true, status: service.snapshot().status });
    }
    if (pathname === "/api/state") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      return sendJson(res, 200, service.snapshot());
    }
    if (pathname === "/api/events") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      return events(req, res);
    }
    if (pathname === "/api/prompt") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) return sendJson(res, 400, { error: "message is required" });
      const source = body.source === undefined ? "user" : body.source;
      if (source !== "user" && source !== "voice") return sendJson(res, 400, { error: "source must be user or voice" });
      try {
        const result = await service.prompt(message, { source });
        return sendJson(res, 200, { ok: true, disposition: result.disposition });
      } catch (err) {
        return sendJson(res, err instanceof PromptRejected ? 409 : 500, { error: err.message });
      }
    }
    if (pathname === "/api/steer") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) return sendJson(res, 400, { error: "message is required" });
      try {
        const result = await service.steer(message);
        return sendJson(res, 200, { ok: true, disposition: result.disposition });
      } catch (err) {
        return sendJson(res, err instanceof PromptRejected ? 409 : 500, { error: err.message });
      }
    }
    if (pathname === "/api/clear-queue") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      try {
        return sendJson(res, 200, { ok: true, cleared: await service.clearQueue() });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    if (pathname === "/api/bots") {
      if (!bots) return sendJson(res, 404, { error: "bots unavailable" });
      if (req.method === "GET") {
        const general = typeof bots.listGeneral === "function" ? bots.listGeneral() : null;
        return sendJson(res, 200, general ? { bots: bots.listBots(), general } : { bots: bots.listBots() });
      }
      if (req.method !== "POST") return methodNotAllowed(res, "GET, POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      try {
        const bot = await bots.addBot(body);
        return sendJson(res, 201, { bot });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    const botHistoryMatch = pathname.match(/^\/api\/bots\/([^/]+)$/);
    if (botHistoryMatch && req.method === "GET") {
      if (!bots || typeof bots.transcript !== "function") return sendJson(res, 404, { error: "bots unavailable" });
      try {
        return sendJson(res, 200, await bots.transcript(decodeURIComponent(botHistoryMatch[1])));
      } catch (err) {
        return sendJson(res, 404, { error: err.message });
      }
    }
    const botOptionsMatch = pathname.match(/^\/api\/bots\/([^/]+)\/options$/);
    if (botOptionsMatch) {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      if (!bots || typeof bots.optionsForBot !== "function") return sendJson(res, 404, { error: "bot options unavailable" });
      let id;
      try {
        id = decodeURIComponent(botOptionsMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed bot id" });
      }
      try {
        return sendJson(res, 200, await bots.optionsForBot(id));
      } catch (err) {
        return sendJson(res, /not found/.test(err.message) ? 404 : 400, { error: err.message });
      }
    }
    const botModelMatch = pathname.match(/^\/api\/bots\/([^/]+)\/model$/);
    if (botModelMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!bots || typeof bots.setBotModel !== "function") return sendJson(res, 404, { error: "bot options unavailable" });
      let id;
      try {
        id = decodeURIComponent(botModelMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed bot id" });
      }
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      if (!body.provider || typeof body.provider !== "string" || !body.modelId || typeof body.modelId !== "string") {
        return sendJson(res, 400, { error: "provider and modelId are required" });
      }
      try {
        return sendJson(res, 200, { ok: true, selection: await bots.setBotModel(id, body.provider, body.modelId) });
      } catch (err) {
        return sendJson(res, /not found/.test(err.message) ? 404 : 400, { error: err.message });
      }
    }
    const botThinkingMatch = pathname.match(/^\/api\/bots\/([^/]+)\/thinking$/);
    if (botThinkingMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!bots || typeof bots.setBotThinking !== "function") return sendJson(res, 404, { error: "bot options unavailable" });
      let id;
      try {
        id = decodeURIComponent(botThinkingMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed bot id" });
      }
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      if (!body.level || typeof body.level !== "string") {
        return sendJson(res, 400, { error: "level is required" });
      }
      try {
        return sendJson(res, 200, { ok: true, selection: await bots.setBotThinking(id, body.level) });
      } catch (err) {
        return sendJson(res, /not found/.test(err.message) ? 404 : 400, { error: err.message });
      }
    }
    const botSessionsMatch = pathname.match(/^\/api\/bots\/([^/]+)\/sessions$/);
    if (botSessionsMatch) {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      if (!bots || typeof bots.listBotSessions !== "function") return sendJson(res, 404, { error: "bot sessions unavailable" });
      let id;
      try {
        id = decodeURIComponent(botSessionsMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed bot id" });
      }
      const limit = parseLimit();
      if (limit === null) return sendJson(res, 400, { error: "limit must be a non-negative integer" });
      try {
        return sendJson(res, 200, pageResponse(await bots.listBotSessions(id, limit)));
      } catch (err) {
        return sendJson(res, 404, { error: err.message });
      }
    }
    const botSessionSwitchMatch = pathname.match(/^\/api\/bots\/([^/]+)\/sessions\/switch$/);
    if (botSessionSwitchMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!bots || typeof bots.switchBotSession !== "function") return sendJson(res, 404, { error: "bot sessions unavailable" });
      let id;
      try {
        id = decodeURIComponent(botSessionSwitchMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed bot id" });
      }
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      if (!body.file || typeof body.file !== "string") return sendJson(res, 400, { error: "file is required" });
      try {
        const result = await bots.switchBotSession(id, body.file);
        const snapshot = result?.snapshot || result || {};
        return sendJson(res, 200, {
          ok: true,
          cancelled: !!result?.cancelled,
          status: snapshot.status || "idle",
          messages: snapshot.messages || [],
        });
      } catch (err) {
        return sendJson(res, /busy/.test(err.message) ? 409 : 400, { error: err.message });
      }
    }
    const botSessionCompactMatch = pathname.match(/^\/api\/bots\/([^/]+)\/sessions\/compact$/);
    if (botSessionCompactMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!bots || typeof bots.compactBotSession !== "function") return sendJson(res, 404, { error: "bot sessions unavailable" });
      let id;
      try {
        id = decodeURIComponent(botSessionCompactMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed bot id" });
      }
      try {
        const result = await bots.compactBotSession(id);
        const snapshot = result?.snapshot || result || {};
        return sendJson(res, 200, {
          ok: true,
          compacted: true,
          status: snapshot.status || "idle",
          messages: snapshot.messages || [],
        });
      } catch (err) {
        return sendJson(res, /busy/.test(err.message) ? 409 : 400, { error: err.message });
      }
    }
    const botSendMatch = pathname.match(/^\/api\/bots\/([^/]+)\/send$/);
    if (botSendMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!bots) return sendJson(res, 404, { error: "bots unavailable" });
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) return sendJson(res, 400, { error: "message is required" });
      const source = body.source === undefined ? "user" : body.source;
      if (source !== "user" && source !== "voice") return sendJson(res, 400, { error: "source must be user or voice" });
      try {
        const reply = await bots.send(decodeURIComponent(botSendMatch[1]), message, { source });
        return sendJson(res, 200, { ok: true, reply });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (pathname === "/api/sessions") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      const limit = parseLimit();
      if (limit === null) return sendJson(res, 400, { error: "limit must be a non-negative integer" });
      return sendJson(res, 200, pageResponse(await service.listSessions(limit)));
    }
    const busyCard = () =>
      board?.listCards().find((c) => c.status === "running" || c.status === "review") || null;

    if (pathname === "/api/sessions/switch") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      if (!body.file || typeof body.file !== "string") {
        return sendJson(res, 400, { error: "file is required" });
      }
      const busy = busyCard();
      if (busy) {
        return sendJson(res, 409, { error: `card ${busy.id} is ${busy.status} — let it finish before switching sessions` });
      }
      try {
        const result = await service.switchSession(body.file);
        if (!result.cancelled && onSessionReset) await onSessionReset();
        return sendJson(res, 200, { ok: true, cancelled: !!result.cancelled });
      } catch (err) {
        return sendJson(res, /busy/.test(err.message) ? 409 : 400, { error: err.message });
      }
    }
    // The audit trail: newest events first, optionally filtered. Read-only
    // observability — the UI drawer and the director's audit tools use it.
    if (pathname === "/api/audit") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      const rawLimit = url.searchParams.get("limit");
      let limit = 50;
      if (rawLimit !== null) {
        if (!/^\d+$/.test(rawLimit)) return sendJson(res, 400, { error: "limit must be an integer between 1 and 200" });
        limit = Number(rawLimit);
        if (limit < 1 || limit > 200) return sendJson(res, 400, { error: "limit must be an integer between 1 and 200" });
      }
      const rawSince = url.searchParams.get("since");
      if (rawSince !== null && !/^\d+$/.test(rawSince) && Number.isNaN(Date.parse(rawSince))) {
        return sendJson(res, 400, { error: "since must be epoch milliseconds or an ISO date" });
      }
      if (!audit) return sendJson(res, 200, { events: [], scannedTruncated: false });
      try {
        const result = await audit.read({
          limit,
          actor: url.searchParams.get("actor") || null,
          type: url.searchParams.get("type") || null,
          cardId: url.searchParams.get("cardId") || null,
          botId: url.searchParams.get("botId") || null,
          q: url.searchParams.get("q") || null,
          since: rawSince,
        });
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    // Voice mode flag: the browser flips it, the director extension reads
    // the same file per turn. Read is tolerant (defaults), write is strict.
    if (pathname === "/api/voice-mode") {
      if (req.method === "GET") {
        return sendJson(res, 200, voiceMode ? voiceMode.get() : { on: false, lang: "fa" });
      }
      if (req.method === "POST") {
        if (!voiceMode) return sendJson(res, 404, { error: "voice mode unavailable" });
        let body;
        try {
          body = await readJson(req, bodyLimit);
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.message });
        }
        try {
          const modeNow = voiceMode.set(body);
          if (audit) await audit.record({ actor: "system", type: "voice_mode_changed", on: modeNow.on, lang: modeNow.lang });
          return sendJson(res, 200, modeNow);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      return methodNotAllowed(res, "GET, POST");
    }
    // Server voice relay (src/app/tts.js): Microsoft Edge neural voices
    // (synthesis on Microsoft's servers, this host only relays mp3 — a
    // browser can't call Edge directly, the required Origin header is
    // unforgeable from JS and gets 403, probed live 2026-12-12), espeak
    // inside the chain as last resort. One short utterance per request;
    // the client chunks long replies itself.
    if (pathname === "/api/tts") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (!text || text.length > 2000) return sendJson(res, 400, { error: "text must be 1..2000 chars" });
      if (body?.lang !== "fa" && body?.lang !== "en") return sendJson(res, 400, { error: "lang must be fa or en" });
      if (!ttsSpeak) return sendJson(res, 501, { error: "tts unavailable" });
      let result;
      try {
        result = await ttsSpeak(text, body.lang);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
      const buf = Buffer.isBuffer(result) ? result : result?.buf;
      if (!buf?.length) return sendJson(res, 501, { error: "tts unavailable" });
      res.writeHead(200, {
        "content-type": result?.contentType || "audio/wav",
        "content-length": buf.length,
        "cache-control": "no-store",
      });
      return res.end(buf);
    }
    // Server hearing fallback (src/app/stt.js): raw 16kHz WAV body in,
    // {text} out. The client calls this only when its browser has no
    // working SpeechRecognition; one utterance segment per request.
    if (pathname === "/api/stt") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      const lang = url.searchParams.get("lang");
      if (lang !== "fa" && lang !== "en") return sendJson(res, 400, { error: "lang must be fa or en" });
      if (!String(req.headers["content-type"] || "").includes("audio/wav")) {
        return sendJson(res, 400, { error: "content-type must be audio/wav" });
      }
      if (!sttTranscribe) return sendJson(res, 501, { error: "stt unavailable" });
      let wav;
      try {
        wav = await readRawBody(req, 12 * 1024 * 1024);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      if (!wav.length) return sendJson(res, 400, { error: "empty audio" });
      let text;
      try {
        text = await sttTranscribe(wav, lang);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
      if (text == null) return sendJson(res, 501, { error: "stt unavailable" });
      return sendJson(res, 200, { text });
    }
    if (pathname === "/api/board") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      if (!board) return sendJson(res, 404, { error: "board unavailable" });
      return sendJson(res, 200, { cards: board.listCards() });
    }
    if (pathname === "/api/board/cards") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!board) return sendJson(res, 404, { error: "board unavailable" });
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      try {
        const sectionBot =
          body.botId && bots
            ? bots.listBots().find((b) => b.id === body.botId || b.name === body.botId)
            : null;
        if (body.botId && bots && !sectionBot) {
          return sendJson(res, 400, { error: `unknown bot: ${body.botId}` });
        }
        // A monorepo section bot (folder inside a bigger repo) may only claim
        // cards inside its section — cross-section work belongs to the parent
        // bot that owns the whole repo.
        if (sectionBot?.root && sectionBot.path !== sectionBot.root && Array.isArray(body.scope)) {
          const rel = path.relative(sectionBot.root, sectionBot.path).split(path.sep).join("/");
          if (rel && !rel.startsWith("..")) {
            const outside = body.scope.find((s) => {
              const p = String(s).replace(/^\.\//, "").replace(/\/+$/, "");
              return p !== rel && !p.startsWith(`${rel}/`);
            });
            if (outside) {
              return sendJson(res, 400, {
                error: `card scope ${outside} is outside this bot's section (${rel}/) — use the parent bot for cross-section work`,
              });
            }
          }
        }
        const botBaseSha = body.botId && bots?.headSha ? await bots.headSha(body.botId) : null;
        // A bot-bound card must never inherit the main repo's HEAD as its
        // base: that commit does not exist in the bot's repo.
        const baseSha = body.baseSha || (body.botId ? botBaseSha : botBaseSha || (await getBaseSha()));
        const card = await board.createCard({ ...body, baseSha });
        return sendJson(res, 201, { card });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    const activityMatch = pathname.match(/^\/api\/board\/cards\/([^/]+)\/activity$/);
    if (activityMatch) {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      if (!board || !onCardActivity) return sendJson(res, 404, { error: "card activity unavailable" });
      let id;
      try {
        id = decodeURIComponent(activityMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed card id" });
      }
      if (!board.listCards().some((c) => c.id === id)) {
        return sendJson(res, 404, { error: `card not found: ${id}` });
      }
      try {
        return sendJson(res, 200, await onCardActivity(id));
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    const requeueMatch = pathname.match(/^\/api\/board\/cards\/([^/]+)\/requeue$/);
    if (requeueMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!board) return sendJson(res, 404, { error: "board unavailable" });
      let id;
      try {
        id = decodeURIComponent(requeueMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed card id" });
      }
      try {
        const card = await board.setStatus(id, "queued", { failReason: null });
        return sendJson(res, 200, { card });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    const publishMatch = pathname.match(/^\/api\/board\/cards\/([^/]+)\/publish$/);
    if (publishMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!board || !onPublishCard) return sendJson(res, 404, { error: "publish unavailable" });
      let id;
      try {
        id = decodeURIComponent(publishMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed card id" });
      }
      const card = board.listCards().find((c) => c.id === id);
      if (!card) return sendJson(res, 404, { error: `card not found: ${id}` });
      let body = {};
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const result = await onPublishCard(card, body);
      return sendJson(res, result.ok ? 200 : 400, { ok: result.ok, result });
    }
    const runMatch = pathname.match(/^\/api\/board\/cards\/([^/]+)\/run$/);
    if (runMatch) {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (!runner) return sendJson(res, 404, { error: "runner unavailable" });
      let id;
      try {
        id = decodeURIComponent(runMatch[1]);
      } catch {
        return sendJson(res, 400, { error: "malformed card id" });
      }
      const card = board ? board.listCards().find((c) => c.id === id) : null;
      if (board && !card) {
        return sendJson(res, 404, { error: `card not found: ${id}` });
      }
      if (card && (card.status === "running" || card.status === "review")) {
        return sendJson(res, 202, { started: id, alreadyRunning: true, state: "running" }); // auto-started already
      }
      if (card && card.status !== "queued") {
        return sendJson(res, 409, { error: `card ${id} is ${card.status}, not queued` });
      }
      runner.runCard(id).catch(() => {}); // scheduler queues it; outcome lands on the board
      // Report the REAL disposition, not a bare "started": a card whose
      // dependency is dead can never start (refuse it loudly), and a card
      // merely waiting on deps/scope/memory is queued, not running —
      // claiming otherwise sends the director off polling a board that
      // will never change.
      const disposition = scheduler && typeof scheduler.describe === "function" ? scheduler.describe(id) : { state: "started" };
      if (disposition.state === "blocked") {
        return sendJson(res, 409, { error: `card ${id} cannot start: ${disposition.reason}` });
      }
      return sendJson(res, 202, { started: id, state: disposition.state, reason: disposition.reason || null });
    }
    if (pathname === "/api/compaction-threshold") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const value = body.thresholdTokens;
      if (value !== null && (!Number.isFinite(value) || value <= 0)) {
        return sendJson(res, 400, { error: "thresholdTokens must be a positive number or null" });
      }
      service.setCompactionThreshold(value);
      return sendJson(res, 200, { ok: true, compactionThresholdTokens: value });
    }
    if (pathname === "/api/new-session") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      const busy = busyCard();
      if (busy) {
        return sendJson(res, 409, { error: `card ${busy.id} is ${busy.status} — let it finish before starting a new chat` });
      }
      try {
        const result = await service.newSession();
        if (!result.cancelled && onSessionReset) await onSessionReset();
        return sendJson(res, 200, { ok: true, cancelled: !!result.cancelled });
      } catch (err) {
        return sendJson(res, /busy/.test(err.message) ? 409 : 500, { error: err.message });
      }
    }
    if (pathname === "/api/compact") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (typeof service.compactNow !== "function") return sendJson(res, 404, { error: "compact unavailable" });
      try {
        const result = await service.compactNow();
        return sendJson(res, 200, {
          ok: true,
          tokensBefore: result?.tokensBefore ?? null,
          estimatedTokensAfter: result?.estimatedTokensAfter ?? null,
        });
      } catch (err) {
        return sendJson(res, /busy/.test(err.message) ? 409 : 400, { error: err.message });
      }
    }
    if (pathname === "/api/abort") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      try {
        await service.abort();
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    if (pathname === "/api/options") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      try {
        return sendJson(res, 200, await service.options());
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    if (pathname === "/api/model") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const provider = typeof body.provider === "string" ? body.provider.trim() : "";
      const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
      if (!provider || !modelId) return sendJson(res, 400, { error: "provider and modelId are required" });
      try {
        return sendJson(res, 200, { ok: true, selection: await service.setModel(provider, modelId) });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    if (pathname === "/api/thinking") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let body;
      try {
        body = await readJson(req, bodyLimit);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const level = typeof body.level === "string" ? body.level.trim() : "";
      if (!level) return sendJson(res, 400, { error: "level is required" });
      try {
        return sendJson(res, 200, { ok: true, selection: await service.setThinking(level) });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    if (pathname.startsWith("/api/")) return sendJson(res, 404, { error: "not found" });
    if (req.method !== "GET") return methodNotAllowed(res, "GET");
    return serveStatic(res, webRoot, pathname);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        sendJson(res, 500, { error: err.message });
      } catch {
        // response already gone
      }
    });
  });

  const app = {
    server,
    port,
    url: "",
    async start() {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      app.port = server.address().port;
      app.url = `http://${host}:${app.port}`;
      return app;
    },
    async stop() {
      for (const res of [...clients]) {
        try {
          res.end();
        } catch {
          // already closed
        }
      }
      clients.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return app;
}
