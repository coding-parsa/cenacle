import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHttpServer } from "../src/adapters/http-server.js";
import { PromptRejected } from "../src/app/chat-service.js";

function fakeService() {
  const subs = new Set();
  const service = {
    prompts: [],
    aborts: 0,
    subscribers: () => subs.size,
    snapshot: () => ({ status: "idle", messages: [], queue: { steering: [], followUp: [] } }),
    async prompt(text) {
      service.prompts.push(text);
      return { disposition: "started" };
    },
    async abort() {
      service.aborts += 1;
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    emit(event) {
      for (const fn of subs) fn(event);
    },
  };
  return service;
}

function webRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pidesk-web-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><div id=\"app\"></div>");
  fs.writeFileSync(path.join(dir, "app.js"), "console.log(1)");
  return dir;
}

async function makeServer(service = fakeService(), options = {}) {
  const server = createHttpServer({ service, webRoot: webRoot(), port: 0, ...options });
  await server.start();
  return { server, service, url: server.url };
}

test("health and state answer json", async () => {
  const { server, url } = await makeServer();
  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, status: "idle" });
  const state = await fetch(`${url}/api/state`);
  assert.equal((await state.json()).status, "idle");
  await server.stop();
});

test("prompt and abort reach the service", async () => {
  const { server, service, url } = await makeServer();
  const prompt = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hello" }),
  });
  assert.equal(prompt.status, 200);
  assert.deepEqual(await prompt.json(), { ok: true, disposition: "started" });
  assert.deepEqual(service.prompts, ["hello"]);
  const abort = await fetch(`${url}/api/abort`, { method: "POST" });
  assert.equal(abort.status, 200);
  assert.equal(service.aborts, 1);
  await server.stop();
});

test("a bad body is 400 and an empty message is 400", async () => {
  const { server, url } = await makeServer();
  const bad = await fetch(`${url}/api/prompt`, { method: "POST", body: "{" });
  assert.equal(bad.status, 400);
  const empty = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "   " }),
  });
  assert.equal(empty.status, 400);
  await server.stop();
});

test("an oversized body is 413", async () => {
  const { server, url } = await makeServer(fakeService(), { bodyLimit: 16 });
  const big = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "x".repeat(100) }),
  });
  assert.equal(big.status, 413);
  await server.stop();
});

test("a rejected prompt is 409 with pi's error", async () => {
  const service = fakeService();
  service.prompt = async () => {
    throw new PromptRejected("agent is busy");
  };
  const { server, url } = await makeServer(service);
  const response = await fetch(`${url}/api/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /busy/);
  await server.stop();
});

test("unknown paths are 404 and wrong methods 405", async () => {
  const { server, url } = await makeServer();
  assert.equal((await fetch(`${url}/nope`)).status, 404);
  assert.equal((await fetch(`${url}/api/prompt`)).status, 405);
  await server.stop();
});

test("static files are served with types and no traversal", async () => {
  const { server, url } = await makeServer();
  const index = await fetch(`${url}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /text\/html/);
  assert.match(await index.text(), /id="app"/);
  const js = await fetch(`${url}/app.js`);
  assert.match(js.headers.get("content-type"), /javascript/);
  const escape = await fetch(`${url}/..%2f..%2fetc%2fpasswd`);
  assert.notEqual(escape.status, 200);
  await server.stop();
});

test("sse sends a snapshot, streams domain events and unsubscribes on close", async () => {
  const { server, service, url } = await makeServer();
  const controller = new AbortController();
  const response = await fetch(`${url}/api/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (needle) => {
    while (!text.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    assert.ok(text.includes(needle), `missing ${needle} in ${text}`);
  };
  await readUntil("event: snapshot");
  assert.equal(service.subscribers(), 1);
  service.emit({ type: "text_delta", index: 0, text: "hi" });
  await readUntil("event: domain");
  assert.match(text, /"text":"hi"/);
  await readUntil("event: state");
  controller.abort();
  const deadline = Date.now() + 1000;
  while (service.subscribers() > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(service.subscribers(), 0);
  await server.stop();
});
