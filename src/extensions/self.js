// Self-awareness tools: the director can inspect the machine it runs on and
// a machine-readable snapshot of its own UI (board, bots, sessions, chat
// state) so it debugs from facts instead of guesses. All hardware facts are
// read live; API failures degrade to "unavailable", never throw.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

const baseUrl =
  process.env.CENACLE_HTTP ||
  process.env.PIDESK_MINI_HTTP ||
  `http://127.0.0.1:${process.env.CENACLE_PORT || process.env.PIDESK_MINI_PORT || 5190}`;

const result = (text) => ({ content: [{ type: "text", text }], details: {} });

async function getJson(pathname) {
  try {
    const response = await fetch(`${baseUrl}${pathname}`);
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  }
}

const fmtBytes = (n) => {
  if (!Number.isFinite(n)) return "unknown";
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.round(n / 1e3)} KB`;
};

function diskInfo(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return `${fmtBytes(total - free)} used of ${fmtBytes(total)} (${Math.round(((total - free) / total) * 100)}% full)`;
  } catch {
    return "unknown";
  }
}

function piVersion() {
  try {
    return execFileSync(process.env.PI_BIN || "pi", ["--version"], { encoding: "utf8", timeout: 3000 }).trim();
  } catch {
    return "unknown";
  }
}

function boardSummary(cards) {
  if (!cards) return "unavailable";
  const counts = {};
  for (const card of cards) counts[card.status] = (counts[card.status] || 0) + 1;
  const parts = Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, n]) => `${n} ${status}`);
  return parts.length ? parts.join(", ") : "empty";
}

export default function selfTools(pi) {
  pi.registerTool({
    name: "self_status",
    label: "Self status",
    description:
      "Live facts about yourself and this machine: CPU, memory, disk, pi/harness version, cwd, current model, chat state, queue, board counts, bots and sessions. Call this before diagnosing environment problems instead of guessing.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const [state, board, bots, sessions] = await Promise.all([
        getJson("/api/state"),
        getJson("/api/board"),
        getJson("/api/bots"),
        getJson("/api/sessions"),
      ]);
      const cpus = os.cpus();
      const lines = [
        `host: ${os.hostname()} (${os.platform()}/${os.arch()})`,
        `cpu: ${cpus.length}x ${cpus[0]?.model || "unknown"}`,
        `memory: ${fmtBytes(os.totalmem() - os.freemem())} used of ${fmtBytes(os.totalmem())} (${fmtBytes(os.freemem())} free)`,
        `disk (${process.cwd()}): ${diskInfo(process.cwd())}`,
        `uptime: ${Math.round(os.uptime() / 3600)}h`,
        `pi: ${piVersion()}`,
        `cwd: ${process.cwd()}`,
        state
          ? `chat: ${state.status}, model ${state.selection?.model ? `${state.selection.model.provider}/${state.selection.model.id}` : "unknown"}, context ${state.stats?.contextTokens ?? "?"} tok`
          : "chat: unavailable",
        `board: ${board ? boardSummary(board.cards) : "unavailable"}`,
        `bots: ${bots ? bots.bots?.length ?? 0 : "unavailable"}`,
        `sessions: ${sessions ? sessions.sessions?.length ?? 0 : "unavailable"}`,
      ];
      return result(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "self_ui_snapshot",
    label: "UI snapshot",
    description:
      "A compact snapshot of exactly what the user sees: chat status and last messages, queue, board cards, bots and sessions. Use it to debug your own UI from the user's point of view.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const [state, board, bots, sessions] = await Promise.all([
        getJson("/api/state"),
        getJson("/api/board"),
        getJson("/api/bots"),
        getJson("/api/sessions"),
      ]);
      const lines = [];
      if (state) {
        lines.push(`chat: ${state.status} (${state.messages?.length || 0} messages), queue: ${state.queue?.steering?.length || 0} steer + ${state.queue?.followUp?.length || 0} follow-up`);
        for (const message of (state.messages || []).slice(-8)) {
          const text = (message.blocks || [])
            .map((b) => (b.kind === "notice" ? `[${b.level || "notice"}] ${b.text || ""}` : b.text || b.output || ""))
            .join("")
            .slice(0, 240);
          if (text) lines.push(`  ${message.role}: ${text}`);
        }
      } else {
        lines.push("chat: unavailable");
      }
      lines.push(
        board
          ? `board:\n${(board.cards || []).map((c) => `  ${c.id} [${c.status}] (${c.tier}) ${c.title}`).join("\n") || "  empty"}`
          : "board: unavailable",
      );
      lines.push(
        bots
          ? `bots: ${(bots.bots || []).map((b) => `${b.name}@${b.path}`).join(", ") || "none"}`
          : "bots: unavailable",
      );
      lines.push(`sessions: ${sessions ? sessions.sessions?.length ?? 0 : "unavailable"}`);
      return result(lines.join("\n"));
    },
  });
}
