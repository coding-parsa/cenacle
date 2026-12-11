import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import docsExtension from "../src/extensions/docs.js";

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-ext-"));
  const tools = new Map();
  const previous = process.cwd();
  process.chdir(dir);
  docsExtension({
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    on() {},
  });
  return { dir, tools, restore: () => process.chdir(previous) };
}

const textOf = (result) => result.content[0].text;

test("docs_write then docs_read round-trips a folder CONTEXT.md", async () => {
  const { dir, tools, restore } = setup();
  try {
    const written = await tools.get("docs_write").execute("c1", {
      path: "src/router",
      content: "# Router\n\nFree-first tiers.\n",
    });
    assert.match(textOf(written), /wrote/);
    assert.equal(fs.readFileSync(path.join(dir, "src/router/CONTEXT.md"), "utf8"), "# Router\n\nFree-first tiers.\n");
    const read = await tools.get("docs_read").execute("c1", { path: "src/router" });
    assert.match(textOf(read), /Free-first tiers/);
  } finally {
    restore();
  }
});

test("docs_append_decision appends under Decisions with the why", async () => {
  const { dir, tools, restore } = setup();
  try {
    await tools.get("docs_write").execute("c1", { path: "src/router", content: "# Router\n" });
    const appended = await tools.get("docs_append_decision").execute("c1", {
      path: "src/router",
      decision: "429 quota advances to the next model in the chain",
      why: "quota errors end the run without a routed retry, so the next user request must move on",
    });
    assert.match(textOf(appended), /recorded/);
    const content = fs.readFileSync(path.join(dir, "src/router/CONTEXT.md"), "utf8");
    assert.match(content, /## Decisions/);
    assert.match(content, /429 quota advances/);
    assert.match(content, /quota errors end the run/);
  } finally {
    restore();
  }
});

test("paths escaping the working directory are refused", async () => {
  const { tools, restore } = setup();
  try {
    const write = await tools.get("docs_write").execute("c1", { path: "../outside", content: "x" });
    assert.match(textOf(write), /outside/i);
    const read = await tools.get("docs_read").execute("c1", { path: "/etc" });
    assert.match(textOf(read), /outside/i);
  } finally {
    restore();
  }
});

test("a symlinked folder escaping the cwd is refused", async () => {
  const { dir, tools, restore } = setup();
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "docs-outside-"));
    fs.symlinkSync(outside, path.join(dir, "link"), "dir");
    const read = await tools.get("docs_read").execute("c1", { path: "link" });
    assert.match(textOf(read), /outside/i);
    const write = await tools.get("docs_write").execute("c1", { path: "link/sub", content: "x" });
    assert.match(textOf(write), /outside/i);
    assert.equal(fs.existsSync(path.join(outside, "sub")), false);
  } finally {
    restore();
  }
});

test("oversized CONTEXT content is refused instead of filling the disk", async () => {
  const { dir, tools, restore } = setup();
  try {
    const result = await tools.get("docs_write").execute("c1", {
      path: "src/big",
      content: "x".repeat(300_000),
    });
    assert.match(textOf(result), /too large/i);
    assert.equal(fs.existsSync(path.join(dir, "src/big/CONTEXT.md")), false);
  } finally {
    restore();
  }
});

test("writing docs onto an existing file path returns an error result, not a throw", async () => {
  const { dir, tools, restore } = setup();
  try {
    fs.writeFileSync(path.join(dir, "afile"), "x");
    const result = await tools.get("docs_write").execute("c1", { path: "afile", content: "y" });
    assert.match(textOf(result), /failed|error/i);
  } finally {
    restore();
  }
});

test("docs_read truncates an oversized CONTEXT.md instead of dumping it whole", async () => {
  const { dir, tools, restore } = setup();
  try {
    fs.mkdirSync(path.join(dir, "src/big"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/big/CONTEXT.md"), `# big\n\n${"rule ".repeat(100_000)}`);
    const read = await tools.get("docs_read").execute("c1", { path: "src/big" });
    assert.ok(textOf(read).length < 300_000, `read returned ${textOf(read).length} chars`);
    assert.match(textOf(read), /truncated/);
  } finally {
    restore();
  }
});

test("a CONTEXT.md that is a directory returns an error result, not a throw", async () => {
  const { dir, tools, restore } = setup();
  try {
    fs.mkdirSync(path.join(dir, "src/weird/CONTEXT.md"), { recursive: true });
    const read = await tools.get("docs_read").execute("c1", { path: "src/weird" });
    assert.match(textOf(read), /failed/i);
  } finally {
    restore();
  }
});

test("reading a folder without CONTEXT.md says so clearly", async () => {
  const { tools, restore } = setup();
  try {
    const read = await tools.get("docs_read").execute("c1", { path: "src/nope" });
    assert.match(textOf(read), /no CONTEXT\.md/i);
  } finally {
    restore();
  }
});
