// Documentation system: every folder owns a CONTEXT.md — what the module is
// for, the decisions behind it, the policies agents must not rediscover by
// trial and error. Agents read it before working in a folder and append
// decisions as they make them. Paths are confined to the session cwd.

import fs from "node:fs";
import path from "node:path";

const MAX_CONTENT_CHARS = 256_000;

const result = (text) => ({ content: [{ type: "text", text }], details: {} });

function resolveInside(rawPath) {
  const base = process.cwd();
  const target = path.resolve(base, String(rawPath || "."));
  if (target !== base && !target.startsWith(`${base}/`)) return null;
  // lexical checks miss symlinks: resolve the nearest existing ancestor
  let existing = target;
  const rest = [];
  while (!fs.existsSync(existing)) {
    rest.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  let realBase = base;
  let real = existing;
  try {
    realBase = fs.realpathSync(base);
    real = fs.realpathSync(existing);
  } catch {
    return target;
  }
  const candidate = path.join(real, ...rest);
  if (candidate !== realBase && !candidate.startsWith(`${realBase}/`)) return null;
  return candidate;
}

export default function docsTools(pi) {
  pi.registerTool({
    name: "docs_read",
    label: "Read folder CONTEXT.md",
    description:
      "Read the CONTEXT.md of a folder: its purpose, decisions, policies and known dead ends. Read before working in unfamiliar folders.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const dir = resolveInside(params.path);
      if (!dir) return result(`refused: path is outside the working directory: ${params.path}`);
      const file = path.join(dir, "CONTEXT.md");
      if (!fs.existsSync(file)) return result(`no CONTEXT.md in ${params.path} yet`);
      try {
        const content = fs.readFileSync(file, "utf8");
        if (content.length > MAX_CONTENT_CHARS) {
          return result(`${content.slice(0, MAX_CONTENT_CHARS)}…[truncated]`);
        }
        return result(content);
      } catch (err) {
        return result(`docs_read failed: ${err.message}`);
      }
    },
  });

  pi.registerTool({
    name: "docs_write",
    label: "Write folder CONTEXT.md",
    description:
      "Write (or replace) a folder's CONTEXT.md: purpose, key decisions with reasons, policies, and dead ends already tried. Keep it short and current.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const dir = resolveInside(params.path);
      if (!dir) return result(`refused: path is outside the working directory: ${params.path}`);
      const content = String(params.content ?? "");
      if (content.length > MAX_CONTENT_CHARS) {
        return result(`refused: content too large (${content.length} chars, max ${MAX_CONTENT_CHARS})`);
      }
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "CONTEXT.md"), content);
      } catch (err) {
        return result(`docs_write failed: ${err.message}`);
      }
      return result(`wrote ${path.join(params.path, "CONTEXT.md")}`);
    },
  });

  pi.registerTool({
    name: "docs_append_decision",
    label: "Record a decision",
    description:
      "Append one decision (with its why) to a folder's CONTEXT.md under ## Decisions. Use when a choice was made that a future agent would otherwise rediscover or re-litigate.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        decision: { type: "string" },
        why: { type: "string" },
      },
      required: ["path", "decision", "why"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const dir = resolveInside(params.path);
      if (!dir) return result(`refused: path is outside the working directory: ${params.path}`);
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        return result(`docs failed: ${err.message}`);
      }
      const file = path.join(dir, "CONTEXT.md");
      const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : `# ${path.basename(dir)}\n`;
      const entry = `- ${params.decision} — because: ${params.why} (${new Date().toISOString().slice(0, 10)})`;
      const next = existing.includes("## Decisions")
        ? `${existing.trimEnd()}\n${entry}\n`
        : `${existing.trimEnd()}\n\n## Decisions\n${entry}\n`;
      if (next.length > MAX_CONTENT_CHARS) {
        return result(`refused: CONTEXT.md would exceed ${MAX_CONTENT_CHARS} chars`);
      }
      try {
        fs.writeFileSync(file, next);
      } catch (err) {
        return result(`docs_append_decision failed: ${err.message}`);
      }
      return result(`recorded decision in ${path.join(params.path, "CONTEXT.md")}`);
    },
  });
}
