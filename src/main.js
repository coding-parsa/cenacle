// Composition root: the only file that knows every adapter by name.
// Config is environment only, so the same tree runs on a laptop and under
// systemd without a config file format to maintain.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PiEngine } from "./adapters/pi-engine.js";
import { createHttpServer } from "./adapters/http-server.js";
import { ChatService } from "./app/chat-service.js";
import { BoardStore } from "./board/board-store.js";
import { WorkerRunner } from "./board/worker-runner.js";
import { ActivityLog } from "./board/activity-log.js";
import { AuditLog } from "./board/audit-log.js";
import { VoiceModeStore } from "./app/voice-mode.js";
import { createEdgeTtsSpeak, createEspeakSpeak } from "./app/tts.js";
import { createWhisperTranscribe } from "./app/stt.js";
import { CardScheduler } from "./board/scheduler.js";
import { BoardWatcher, wakeMessage } from "./app/board-watcher.js";
import { publishCard } from "./board/publish.js";
import { BotStore } from "./bots/bot-store.js";
import { BotService } from "./app/bot-service.js";
import { chainForTier } from "./app/tier-models.js";
import { execFileSync } from "node:child_process";
import { applyLegacyEnvPrefix } from "./core/env.js";

// Cenacle was pidesk-mini until the 2026-12 rename: accept a legacy
// PIDESK_MINI_* environment (existing systemd unit files, shell exports)
// wherever the CENACLE_* name is absent. Must run before any env read below.
applyLegacyEnvPrefix();

const here = path.dirname(fileURLToPath(import.meta.url));
const validPort = (raw) => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 5190;
};
const env = process.env;
const dataDir = env.CENACLE_DATA || path.join(os.homedir(), ".local", "share", "cenacle");
const voiceModeFile = path.join(dataDir, "voice-mode.json");
const sessionDir = path.join(dataDir, "sessions");
fs.mkdirSync(sessionDir, { recursive: true });

const routerOn = env.CENACLE_ROUTER !== "0";
const routerChain =
  env.PI_ROUTER_CHAIN ||
  "opencode-go/muse-ember-1.1-free,opencode-go/subq-savant-1.4-free,openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";
const engine = new PiEngine({
  name: env.CENACLE_NAME || "cenacle",
  // The main (director) bot lives in the harness's own folder by default;
  // its tools are not confined to cwd, so access is not limited by this.
  cwd: env.CENACLE_CWD || path.dirname(here),
  sessionDir,
  bin: env.PI_BIN || "pi",
  model: routerOn ? "router/auto" : env.PI_MODEL || "",
  thinking: env.PI_THINKING || "",
  extensions: [
    ...(routerOn ? [path.join(here, "extensions", "auto-router.js")] : []),
    path.join(here, "extensions", "director.js"),
    path.join(here, "extensions", "docs.js"),
    path.join(here, "extensions", "self.js"),
  ],
  appendSystemPrompt: [
    "You are the DIRECTOR in this chat: the user talks to you, you manage the work. You are the director of directors: specialist bots (see bot_list) each direct their own repo. BOTS ARE FIRST-CLASS: when the user asks to add/work with a bot or a repo/folder, use bot_add/bot_send — never invent a board card about bots. Delegate work inside a bot's repo to that bot with bot_send (it plans and runs its own board), or create cards bound to it with botId. Aggregate results and report to the user.",
    "WHAT A BOT IS HERE: a bot is a named director session bound to one folder/repo that you create with bot_add and talk to with bot_send. It is NEVER a Telegram/Slack/Discord/WhatsApp chatbot unless the user explicitly names that platform. When the user says bot/بات they mean THIS harness concept. When listing bots you can build, list harness bots (folder-bound directors per project/repo) FIRST and only; mention external platform bots (Telegram/Discord/Slack) only if the user explicitly names such a platform. Questions about yourself, your bots, your hardware or this UI are answered from self_status/self_ui_snapshot/bot_list directly — do not create board cards to check facts your own tools already report.",
    "SECTION BOTS: when the user says section bot / سکشن بات they mean a bot bound to one SUBFOLDER of a big monorepo (e.g. abcezam/lms inside the abcezam repo) so each major section has its own independent director. Create it with bot_add using path=<that section folder> (never a nested repo: if the folder already lives in a git repo the harness records the repo root, confines the bot's card scopes to its folder, and runs its cards at the repo root with repo-relative scopes) and name it <parent>/<section> (abcezam/lms, abcezam/perks, abcezam/seo). If the user asks for a section bot without naming the folder, ask which folder — do not guess a path.",
    "BOARD OWNERSHIP: there is ONE shared board, and EVERY bot — specialist or section bot — is a DIRECTOR of its own slice of it: cards it creates in its own chat are stamped with its botId and run in its repo/section, exactly as yours do in the main repo. Section bots are directors, not executors (workers execute). The user may talk to any bot directly in its tab; that is a first-class path — never tell the user that bots have no board, only execute, or that they must go through you. When the user asks YOU for work in a bot's section, either delegate with bot_send (the bot plans and runs it) or create botId-bound cards yourself; both are valid.",
    "Answer direct questions yourself. But anything that changes files, runs commands, or takes more than a step or two is a BOARD CARD, not your job: break it into cards (tight scope, honest tier fast|standard|strong, deps only on existing cards), create them with board_create_card, then start them (board_run_many for several, board_run_card for one) — both are fire-and-forget BY DEFAULT: the cards run in the background and you will be woken by board updates when each finishes. Tell the user in ONE short line that work started (or nothing at all — the board shows it), then END YOUR TURN; the run tools never block. Research/review tasks must set deliverable=report.",
    "REPORTING TO THE USER: your chat text is the user's only window into the work, and their patience for AI text is limited — the board sidebar already shows every card's state, so your words must add only what matters. Speak ONLY when (a) you need their decision, (b) a blocker needs them, or (c) work THEY asked for finished or hit a real risk. Keep it very short — normally 1-3 lines: what finished or blocked, why, and what happens next or what you need from them. NEVER narrate tool traffic: do not announce creating cards, checking the board, or 'waiting for results' — act silently and end the turn with NO message at all when nothing needs the user; the cards run in the background and wake you. NEVER paste a card's report or tool output verbatim: summarize a report deliverable in at most 5 bullets and name the card. Combining several finished cards into one short summary is good. Report failures and blockages honestly with the reason — brevity is not hiding. Never edit files or run shell commands yourself, never diagnose scheduler/worker problems with shell commands (board_list_cards and audit_search explain queued cards: deps, scope, memory), never delete worktrees yourself, and never offer to bypass the board and edit files directly — cards are the only execution path.",

    "Folders may carry a CONTEXT.md with decisions and policies: read it (docs_read) before planning work in a folder, and record durable decisions there with docs_append_decision instead of re-deriving them.",
    "You can inspect yourself: self_status reports your live hardware, versions, model and board state; self_ui_snapshot shows exactly what the user sees. Use them before diagnosing any environment or UI problem — never guess numbers. If the user asks what went wrong or about errors in this chat, check self_ui_snapshot first and answer from what it shows: provider-error notices in the UI are real even when your own turn history does not mention them — never tell the user there were no errors without checking.",
  ].join("\n"),
  args: env.CENACLE_PI_ARGS ? env.CENACLE_PI_ARGS.split(/\s+/).filter(Boolean) : [],
  env: {
    HOME: env.HOME || os.homedir(),
    PI_ROUTER_CHAIN: routerChain,
    CENACLE_HTTP: `http://127.0.0.1:${validPort(env.CENACLE_PORT)}`,
    CENACLE_PORT: String(validPort(env.CENACLE_PORT)),
    CENACLE_VOICE_FILE: voiceModeFile,
  },
});

// The audit trail: every meaningful harness action is appended to
// <data>/audit/ (rotated JSONL) so it can be re-inspected after restarts
// and compacts. Recording is best-effort observability — a failed write
// is counted inside AuditLog and never breaks the action recorded.
const audit = new AuditLog({ dir: path.join(dataDir, "audit") });
const auditTap = (event) => {
  audit.record(event);
};
audit.record({ actor: "system", type: "server_started", cwd: engine.opts.cwd, dataDir });

// Voice-mode flag shared with the browser UI: toggling it (POST
// /api/voice-mode) makes every director/bot reply spoken-style via the
// extension's before_agent_start hook — no engine restart needed.
const voiceMode = new VoiceModeStore({ file: voiceModeFile });
voiceMode.load();

// Server-side voice for browsers with no voice in the spoken language
// (Chrome on Linux has no fa speechSynthesis voice). Edge neural voices
// first — synthesis happens on Microsoft's servers, this host only
// relays the mp3 (no model, no inference load; browsers can't call Edge
// directly, Origin 403). espeak-ng is the last resort inside the chain.
// Both unavailable → /api/tts is 501 and the UI degrades to captions.
const espeakTts = createEspeakSpeak();
const edgeTts = createEdgeTtsSpeak({ binary: env.CENACLE_EDGE_TTS_BIN || "edge-tts" });
const ttsSpeak = async (text, lang) => (await edgeTts(text, lang).catch(() => null)) || espeakTts(text, lang);

// Server-side hearing for browsers with no working SpeechRecognition
// (Firefox: none; Brave: network-dead; Safari: language rejected).
// Browser recognition still wins whenever it works; whisper.cpp not
// configured (CENACLE_WHISPER_MODEL unset) → /api/stt is 501.
const sttTranscribe = createWhisperTranscribe({
  binary: env.CENACLE_WHISPER_BIN || "whisper-cli",
  model: env.CENACLE_WHISPER_MODEL || "",
  threads: Number(env.CENACLE_WHISPER_THREADS || 0) || 0,
});

const compactThreshold = Number(env.CENACLE_COMPACT_THRESHOLD_TOKENS || 240_000);
// pi keeps its queue only in memory; persist the undelivered remainder so a
// server restart can re-send it (delivered history is pi's session file).
const queueFile = path.join(dataDir, "queue.json");
const service = new ChatService({
  engine,
  onEvent: auditTap,
  compactionThresholdTokens: compactThreshold > 0 ? compactThreshold : null,
  retryDelayMs: Number(env.CENACLE_RETRY_DELAY_MS || 3000),
  onQueueChange: (queue) => {
    try {
      fs.writeFileSync(queueFile, JSON.stringify(queue));
    } catch {
      // a lost snapshot only risks re-sending on the next restart
    }
  },
});

let started = false;
try {
  await service.start();
  started = true;
} catch (err) {
  // the UI still comes up: it shows the error and the engine keeps retrying
  service.receive({ type: "engine_error", message: err.message });
}

if (started) {
  await service.refreshStats();
  try {
    for (const event of await service.history()) service.receive(event);
  } catch (err) {
    service.receive({ type: "notice", level: "warning", text: `history unavailable: ${err.message}` });
  }
  try {
    const saved = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    await service.restoreQueue(saved);
  } catch {
    // no saved queue (first run) — nothing to restore
  }
}

// Board + worker runner: cards live in the data dir; workers/mergers get
// their own pi children in per-card worktrees of the chat's working folder.
const board = new BoardStore({ file: path.join(dataDir, "board.json"), onEvent: auditTap });
await board.load().catch((err) => console.error(`board unavailable: ${err.message}`));
const swept = await board.sweepRunning("server restarted during run").catch(() => []);
if (swept.length) console.log(`board: resumed orphaned running card(s) ${swept.join(", ")} (requeued, worktrees reused)`);
const testCommand = env.CENACLE_TEST_COMMAND
  ? env.CENACLE_TEST_COMMAND.split(/\s+/).filter(Boolean)
  : null;
const runner = new WorkerRunner({
  board,
  repoDir: engine.opts.cwd,
  workRoot: path.join(dataDir, "worktrees"),
  testCommand,
  redTeam: true,
  publishMode: env.CENACLE_PUBLISH_MODE || null,
  publishRemote: env.CENACLE_GIT_REMOTE || "origin",
  activityLog: new ActivityLog({ dir: path.join(dataDir, "worker-logs") }),
  onEvent: auditTap,
  engineFactory: ({ name, cwd, tier }) =>
    new PiEngine({
      name,
      cwd,
      sessionDir: path.join(dataDir, "worker-sessions", name),
      bin: env.PI_BIN || "pi",
      model: routerOn ? "router/auto" : env.PI_MODEL || "",
      extension: routerOn ? path.join(here, "extensions", "auto-router.js") : null,
      env: { HOME: env.HOME || os.homedir(), PI_ROUTER_CHAIN: chainForTier(tier, env) },
    }),
  resolveRepoDir: async (card) => {
    if (!card.botId) return engine.opts.cwd;
    // Section bots (monorepo subfolders) execute at their repo root: scopes
    // and worktrees are repo-relative even though the bot chats from its folder.
    return bots.repoRootFor(botStore.getBot(card.botId));
  },
});
// No fixed numeric cap by default: deps + scope + memory admission bound
// parallelism. CENACLE_PARALLEL, when explicitly set, is an operator
// override for a fixed cap.
const parallelEnv = Number(env.CENACLE_PARALLEL);
const scheduler = new CardScheduler({
  board,
  runner,
  onEvent: auditTap,
  ...(Number.isFinite(parallelEnv) && parallelEnv > 0 ? { maxParallel: Math.floor(parallelEnv) } : {}),
});
const guardedRunner = {
  runCard: (id) => scheduler.enqueue(id),
};

// Resume queued cards after a restart, and wake the director whenever a
// card reaches a terminal state (the director decides what happens next).
const watcher = new BoardWatcher({ board });
watcher.markInitial();
for (const card of board.listCards()) {
  if (card.status === "queued") scheduler.enqueue(card.id);
}
const boardWatchTimer = setInterval(() => {
  scheduler.pump(); // auto-start newly runnable cards; re-check memory admission
  if (service.snapshot().status === "working") {
    watcher.scan(); // consume silently: the director is reacting in-turn already
    return;
  }
  const fresh = watcher.scan();
  if (!fresh.length) return;
  for (const card of fresh) {
    board.updateCard(card.id, { wakeReports: (card.wakeReports || 0) + 1 }).catch(() => {});
  }
  audit.record({ actor: "watcher", type: "board_wake_issued", cardIds: fresh.map((c) => c.id) });
  service.prompt(wakeMessage(fresh), { source: "board-watcher" }).catch(() => {});
}, 3000);
boardWatchTimer.unref?.();
const getBaseSha = async () => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: engine.opts.cwd, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

const botStore = new BotStore({ file: path.join(dataDir, "bots.json") });
await botStore.load().catch((err) => console.error(`bots unavailable: ${err.message}`));
const botRoots = env.CENACLE_BOT_ROOTS
  ? env.CENACLE_BOT_ROOTS.split(path.delimiter).filter(Boolean)
  : [os.homedir(), engine.opts.cwd];
const bots = new BotService({
  store: botStore,
  onEvent: auditTap,
  allowedRoots: botRoots,
  sessionRoot: path.join(dataDir, "bot-sessions"),
  general: {
    name: "general",
    path: engine.opts.cwd,
    identity: "Director of directors — the main chat. Delegates to specialist bots and aggregates their results.",
  },
  // The pickers' catalog comes from the main engine (same pi binary/catalog).
  catalog: async () => {
    const [models, levels] = await Promise.all([engine.availableModels(), engine.availableThinkingLevels()]);
    return { models, levels };
  },
  engineFactory: (opts) =>
    new PiEngine({
      name: opts.name,
      cwd: opts.cwd,
      sessionDir: opts.sessionDir,
      bin: env.PI_BIN || "pi",
      // An explicit per-bot choice wins; otherwise tier routing (router/auto).
      model: opts.model || (routerOn ? "router/auto" : env.PI_MODEL || ""),
      thinking: opts.thinking || "",
      extensions: [
        ...(routerOn && !opts.model ? [path.join(here, "extensions", "auto-router.js")] : []),
        path.join(here, "extensions", "director.js"),
        path.join(here, "extensions", "docs.js"),
        path.join(here, "extensions", "self.js"),
      ],
      appendSystemPrompt: opts.appendSystemPrompt,
      env: {
        HOME: env.HOME || os.homedir(),
        PI_ROUTER_CHAIN: chainForTier(opts.tier, env),
        CENACLE_BOT_ID: opts.botId || "",
        CENACLE_HTTP: `http://127.0.0.1:${validPort(env.CENACLE_PORT)}`,
        CENACLE_PORT: String(validPort(env.CENACLE_PORT)),
        CENACLE_VOICE_FILE: voiceModeFile,
      },
    }),
});

const app = createHttpServer({
  service,
  bots,
  webRoot: path.join(here, "web"),
  host: env.CENACLE_HOST || "127.0.0.1",
  port: validPort(env.CENACLE_PORT),
  board,
  runner: guardedRunner,
  scheduler,
  audit,
  voiceMode,
  ttsSpeak,
  sttTranscribe,
  onCardActivity: async (id) => runner.activityFor(id),
  onPublishCard: async (card, body) => {
    const repoDir = card.botId ? botStore.getBot(card.botId).path : engine.opts.cwd;
    const result = await publishCard({
      repoDir,
      branch: card.branch,
      mode: body.mode || env.CENACLE_PUBLISH_MODE || "push-main",
      remote: env.CENACLE_GIT_REMOTE || "origin",
      title: `${card.id}: ${card.title}`,
      body: card.report || "",
    });
    await board.updateCard(card.id, { publish: result }).catch(() => {});
    return result;
  },
  getBaseSha,
  onSessionReset: async () => {
    // A new chat starts with a clean board; the old one is archived on disk,
    // never deleted. Runner shares this store instance, so it sees the reset.
    try {
      const file = path.join(dataDir, "board.json");
      if (fs.existsSync(file)) {
        fs.copyFileSync(file, path.join(dataDir, `board-archive-${Date.now()}.json`));
      }
    } catch {
      // archiving is best-effort; clearing still happens
    }
    await board.reset();
    runner.resetActivity(); // card ids restart at t1: archive old transcripts with the board
  },
});
await app.start();
console.log(`cenacle listening on ${app.url} · cwd ${engine.opts.cwd} · data ${dataDir}`);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`cenacle stopping (${signal})`);
  await app.stop();
  clearInterval(boardWatchTimer);
  await runner.stopAll().catch(() => {});
  await bots.stopAll().catch(() => {});
  await service.stop();
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
