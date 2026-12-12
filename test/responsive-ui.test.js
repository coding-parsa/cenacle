// Responsive contract: the layout bands, drawer hooks and mobile
// ergonomics from docs/specs/responsive-ui.md must stay in the shipped
// CSS/HTML/JS. (Layout itself is verified in a real browser at many
// viewport sizes; this guards the hooks those checks rely on.)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "web");
const css = fs.readFileSync(path.join(web, "style.css"), "utf8");
const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
const app = fs.readFileSync(path.join(web, "app.js"), "utf8");

test("shell is fluid on wide screens and dvh-height everywhere", () => {
  assert.match(css, /\.shell\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*clamp\(/s);
  assert.match(css, /height:\s*100dvh/);
  assert.match(css, /env\(safe-area-inset-bottom/);
});

test("board is a drawer at <=900px, toggled from the header", () => {
  assert.match(css, /@media \(max-width: 900px\)/);
  assert.match(css, /body\.board-open \.board\s*\{[^}]*transform:\s*none/s);
  assert.match(css, /\.board\s*\{[^}]*transform:\s*translateX\(105%\)/s);
  for (const id of ["board-toggle", "board-badge", "board-close", "board-scrim"]) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html needs #${id}`);
    assert.match(app, new RegExp(id.replaceAll("-", "[-]")), `app.js must wire #${id}`);
  }
  assert.match(app, /boardBadge/);
  assert.match(app, /matchMedia\("\(min-width: 901px\)"\)/); // resize past the band closes the drawer
});

test("attack pass: badge counts all cards, not the filtered view", () => {
  // filtering the board by bot must not understate the header badge
  assert.match(app, /allCards\.filter\(\(c\) => c\.status === "queued"/);
  assert.match(app, /allCards\.some\(\(c\) => c\.status === "failed"/);
});

test("attack pass: Escape closes only the topmost layer; drawer traps Tab", () => {
  assert.match(app, /!cardActivityDialog\.hidden/); // drawer Escape yields to a modal above it
  assert.match(app, /drawerFocusables/);
  assert.match(app, /setBoardOpen\(false, \{ focusToggle: true \}\)/);
});

test("attack pass: model dropdown opens upward on short screens; long tokens wrap", () => {
  assert.match(css, /@media \(max-height: 560px\) \{[^}]*#model-list, #bot-model-list \{ top: auto; bottom: calc\(100% \+ 4px\);/s);
  for (const sel of [".card-scope", ".card-branch", ".card-fail", ".session-row"]) {
    assert.match(css, new RegExp(`${sel.replace(".", "\\.")} \\{[^}]*overflow-wrap:\\s*anywhere`), `${sel} must wrap long tokens`);
  }
  assert.match(css, /\.main-col > \* \{ min-width: 0; \}/); // no min-content chain can widen the column
});

test("every 'new' button compacts in place (bot view and main header alike)", () => {
  assert.match(html, /id="bot-compact"[^>]*>new<\/button>/); // label: new — action: compact
  assert.match(app, /sessions\/compact/);
  assert.match(app, /fetch\("\/api\/compact"/); // the main header's new button compacts too
  assert.doesNotMatch(app, /botFreshSession/); // compacting keeps the same session file: no fresh-state to track
  assert.match(css, /\.bot-tabs \{ flex: 1 1 0%/); // basis 0: tabs shrink/scroll instead of wrapping the button to its own row
});

test("bot compact button disables itself while a compaction is in flight", () => {
  assert.match(app, /botCompactBtn\.disabled = true/);
  assert.match(app, /botCompactBtn\.disabled = false/);
});

test("bot view has model + thinking pickers like the main chat", () => {
  assert.match(html, /id="bot-model-input"/);
  assert.match(html, /id="bot-thinking-select"/);
  assert.match(app, /\/options`\)/); // loads /api/bots/:id/options
  assert.match(app, /sessions\/compact/);
  assert.match(css, /#bot-model-list/);
});

test("settings popover lives outside the composer so it opens in bot view too", () => {
  const formAt = html.indexOf('id="composer"');
  const settingsAt = html.indexOf('id="settings"');
  const formEnd = html.indexOf("</form>", formAt);
  assert.ok(settingsAt > -1 && (settingsAt < formAt || settingsAt > formEnd), "settings panel must not be inside #composer (hidden in bot mode)");
  assert.match(css, /#settings \{[^}]*position:\s*fixed/s);
  assert.match(app, /settingsPanel\.hidden/); // drawer Escape/trap yield to the open popover
});

test("the pre-rename last-bot preference migrates instead of being lost", () => {
  assert.match(html, /<title>Cenacle<\/title>/);
  assert.match(app, /const LAST_BOT_KEY = "cenacle:lastBotId"/);
  assert.match(app, /LEGACY_LAST_BOT_KEY = "pidesk-mini:lastBotId"/);
});

test("small screens stack controls and keep targets tappable", () => {
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /@media \(max-width: 420px\)/);
  assert.match(css, /@media \(pointer: coarse\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /@media \(max-height: 560px\)/);
  // form fields >= 16px on small screens so iOS does not zoom on focus
  const small = css.slice(css.indexOf("@media (max-width: 900px)"));
  assert.match(small, /font-size:\s*16px/);
});
