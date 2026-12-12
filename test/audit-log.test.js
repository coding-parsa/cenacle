import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuditLog } from "../src/board/audit-log.js";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "cenacle-audit-"));
const linesOf = (file) =>
  fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("round-trip: events persist, enriched with id/ts, read newest first", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir });
  await log.record({ actor: "board", type: "card_created", cardId: "t1", title: "Alpha" });
  await log.record({ actor: "scheduler", type: "card_started", cardId: "t1" });
  const reread = new AuditLog({ dir }); // fresh instance: durability across restart
  const { events, scannedTruncated } = await reread.read({ limit: 10 });
  assert.equal(scannedTruncated, false);
  assert.deepEqual(events.map((e) => e.type), ["card_started", "card_created"]);
  assert.equal(events[1].cardId, "t1");
  assert.ok(events[0].id && Number.isFinite(events[0].ts));
});

test("concurrent records keep call order, one JSON object per line", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir });
  await Promise.all(
    Array.from({ length: 50 }, (_, i) => log.record({ actor: "x", type: "tick", n: i })),
  );
  const stored = linesOf(path.join(dir, "audit.jsonl"));
  assert.deepEqual(stored.map((e) => e.n), Array.from({ length: 50 }, (_, i) => i));
});

test("rotation bounds generations and keeps the newest events readable", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir, maxBytes: 300, maxFiles: 3 });
  for (let i = 0; i < 40; i++) await log.record({ actor: "x", type: "tick", n: i, pad: "p".repeat(40) });
  const files = fs.readdirSync(dir).filter((f) => f.startsWith("audit"));
  assert.ok(files.length <= 3, `expected <=3 generations, got ${files.join(",")}`);
  const { events } = await log.read({ limit: 5 });
  assert.deepEqual(events.map((e) => e.n), [39, 38, 37, 36, 35]);
});

test("a single line larger than maxBytes is written alone, never loops", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir, maxBytes: 200, maxFiles: 2 });
  await log.record({ actor: "x", type: "big", blob: "b".repeat(5000) });
  await log.record({ actor: "x", type: "after" });
  const { events } = await log.read({ limit: 5 });
  assert.deepEqual(events.map((e) => e.type), ["after", "big"]);
  assert.ok(events[1].blob.length < 5000, "oversized string must be truncated");
});

test("sanitization: secrets redacted, long strings truncated, circular safe, invalid dropped", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir, maxString: 20 });
  const circular = { actor: "x", type: "circ" };
  circular.self = circular;
  await log.record({ actor: "x", type: "secrets", password: "hunter2", nested: { apiKey: "k" }, note: "n".repeat(100) });
  await log.record(circular);
  await log.record({}); // no type: dropped, must not throw
  await log.record(null);
  const { events } = await log.read({ limit: 10 });
  const secrets = events.find((e) => e.type === "secrets");
  assert.equal(secrets.password, "[redacted]");
  assert.equal(secrets.nested.apiKey, "[redacted]");
  assert.ok(secrets.note.startsWith("n".repeat(20)) && /truncated 80 chars/.test(secrets.note));
  assert.ok(events.some((e) => e.type === "circ"));
  assert.ok(log.dropped >= 2);
  for (const e of linesOf(path.join(dir, "audit.jsonl"))) assert.ok(e.type, "no partial/invalid lines");
});

test("a torn final line (crash mid-append) is skipped, good events survive", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir });
  await log.record({ actor: "x", type: "good1" });
  await log.record({ actor: "x", type: "good2" });
  fs.appendFileSync(path.join(dir, "audit.jsonl"), '{"id":"x","ts":1,"type":"torn","act');
  const { events } = await log.read({ limit: 10 });
  assert.deepEqual(events.map((e) => e.type), ["good2", "good1"]);
});

test("filters: actor/type/cardId/botId/q/since, newest first", async () => {
  const dir = tempDir();
  let now = 1000;
  const log = new AuditLog({ dir, now: () => now });
  await log.record({ actor: "board", type: "card_created", cardId: "t1", botId: "b1", title: "Fix Login bug" });
  now = 2000;
  await log.record({ actor: "runner", type: "merge_result", cardId: "t1", botId: "b1", outcome: "merged" });
  now = 3000;
  await log.record({ actor: "board", type: "card_created", cardId: "t2", botId: "b2", title: "Other" });
  const types = async (opts) => (await log.read(opts)).events.map((e) => `${e.type}:${e.cardId}`);
  assert.deepEqual(await types({ actor: "board" }), ["card_created:t2", "card_created:t1"]);
  assert.deepEqual(await types({ type: "merge_result" }), ["merge_result:t1"]);
  assert.deepEqual(await types({ cardId: "t1" }), ["merge_result:t1", "card_created:t1"]);
  assert.deepEqual(await types({ botId: "b2" }), ["card_created:t2"]);
  assert.deepEqual(await types({ q: "login BUG" }), ["card_created:t1"]);
  assert.deepEqual(await types({ since: 2000 }), ["card_created:t2", "merge_result:t1"]);
});

test("scan budget: tiny maxScanBytes reports scannedTruncated instead of reading forever", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir, maxScanBytes: 120 });
  for (let i = 0; i < 10; i++) await log.record({ actor: "x", type: "tick", n: i, pad: "p".repeat(60) });
  const { events, scannedTruncated } = await log.read({ limit: 50 });
  assert.equal(scannedTruncated, true);
  assert.ok(events.length >= 1 && events.length < 10);
});

test("unwritable audit dir: record never throws, read degrades to empty", async () => {
  const base = tempDir();
  const fileAsDir = path.join(base, "not-a-dir");
  fs.writeFileSync(fileAsDir, "x");
  const log = new AuditLog({ dir: fileAsDir });
  await log.record({ actor: "x", type: "tick" }); // must resolve, not reject
  assert.ok(log.dropped >= 1);
  const { events } = await log.read({ limit: 5 });
  assert.deepEqual(events, []);
});

test("attack: a fresh instance after restart continues rotation from the existing file", async () => {
  const dir = tempDir();
  const first = new AuditLog({ dir, maxBytes: 250, maxFiles: 2 });
  await first.record({ actor: "x", type: "a", pad: "p".repeat(80) });
  await first.record({ actor: "x", type: "b", pad: "p".repeat(80) });
  const second = new AuditLog({ dir, maxBytes: 250, maxFiles: 2 });
  await second.record({ actor: "x", type: "c", pad: "p".repeat(80) });
  await second.record({ actor: "x", type: "d", pad: "p".repeat(80) });
  const files = fs.readdirSync(dir).filter((f) => f.startsWith("audit"));
  assert.ok(files.length <= 2, files.join(","));
  const { events } = await second.read({ limit: 10 });
  assert.deepEqual(events.map((e) => e.type), ["d", "c", "b", "a"].filter((t) => events.some((e) => e.type === t)));
  assert.equal(events[0].type, "d");
});

test("attack: since accepts an ISO date string as well as epoch ms", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir, now: () => Date.parse("2026-12-12T10:00:00Z") });
  await log.record({ actor: "x", type: "before" });
  const { events } = await log.read({ since: "2026-12-12T11:00:00Z" });
  assert.deepEqual(events, []);
  const { events: all } = await log.read({ since: "2026-12-12T09:00:00Z" });
  assert.deepEqual(all.map((e) => e.type), ["before"]);
});

test("attack: maxFiles=1 rotation discards the old generation and stays readable", async () => {
  const dir = tempDir();
  const log = new AuditLog({ dir, maxBytes: 450, maxFiles: 1 });
  for (let i = 0; i < 6; i++) await log.record({ actor: "x", type: "tick", n: i, pad: "p".repeat(50) });
  const files = fs.readdirSync(dir).filter((f) => f.startsWith("audit"));
  assert.deepEqual(files, ["audit.jsonl"]);
  const { events } = await log.read({ limit: 3 });
  assert.deepEqual(events.map((e) => e.n), [5, 4, 3]);
});

test("read on a never-written log returns empty instead of throwing", async () => {
  const log = new AuditLog({ dir: path.join(tempDir(), "missing") });
  assert.deepEqual(await log.read({ limit: 5 }), { events: [], scannedTruncated: false });
});
