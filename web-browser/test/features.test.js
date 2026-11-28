import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { serializeResult } from "../lib/rpc-handlers.js";
import { buildSnapshot } from "../lib/snapshot.js";
import { keyDescription } from "../lib/interactions.js";
import { PICK_SCRIPT } from "../lib/page-scripts.js";
import { withBrowser } from "./browser-fixture.js";

test("serializeResult handles primitives, nulls, arrays, and nested objects", () => {
  assert.equal(serializeResult(null), "null");
  assert.equal(serializeResult(undefined), "undefined");
  assert.equal(serializeResult(42), "42");
  assert.equal(serializeResult([]), "[]");
  assert.equal(serializeResult(["hello", "world"]), "hello\nworld");
  assert.equal(serializeResult([1, null, true]), "1\nnull\ntrue");
  assert.equal(serializeResult({ a: 1, nested: { b: 2 } }), 'a: 1\nnested: {"b":2}');
  assert.equal(
    serializeResult([{ tag: "div", id: "x" }, { tag: "span", id: "y" }]),
    "tag: div\nid: x\n\ntag: span\nid: y",
  );
});

test("buildSnapshot formats header, values, and AX states", () => {
  const tabState = { refs: new Map(), nextRef: 1, refContext: null };
  const axNodes = [
    { nodeId: "1", ignored: false, role: { value: "RootWebArea" }, childIds: ["2", "3", "4", "5"] },
    {
      nodeId: "2",
      backendDOMNodeId: 10,
      role: { value: "heading" },
      name: { value: "Settings" },
      properties: [{ name: "level", value: { value: 2 } }],
    },
    {
      nodeId: "3",
      backendDOMNodeId: 11,
      role: { value: "textbox" },
      name: { value: "Email" },
      value: { value: "alice@example.com" },
      properties: [
        { name: "required", value: { value: true } },
        { name: "focused", value: { value: true } },
      ],
    },
    {
      nodeId: "4",
      backendDOMNodeId: 12,
      role: { value: "checkbox" },
      name: { value: "Subscribe" },
      properties: [{ name: "checked", value: { value: "true" } }],
    },
    {
      nodeId: "5",
      backendDOMNodeId: 13,
      role: { value: "button" },
      name: { value: "Save" },
      properties: [
        { name: "disabled", value: { value: true } },
        { name: "expanded", value: { value: false } },
      ],
    },
  ];

  const text = buildSnapshot(axNodes, tabState, {
    pageInfo: { title: "App Settings", url: "https://example.com/settings" },
  });
  assert.equal(
    text,
    [
      "# App Settings — https://example.com/settings",
      '@e1 heading "Settings" [level=2]',
      '@e2 textbox "Email" value="alice@example.com" [required, focused]',
      '@e3 checkbox "Subscribe" [checked]',
      '@e4 button "Save" [disabled, collapsed]',
    ].join("\n"),
  );
});

test("keyDescription attaches editing commands for Ctrl/Meta shortcuts", () => {
  assert.deepEqual(keyDescription("Control+a").commands, ["selectAll"]);
  assert.deepEqual(keyDescription("Control+Shift+z").commands, ["redo"]);
  assert.equal(keyDescription("Shift+a").commands, undefined);
});

const fixture = `<!doctype html>
<title>Feature Fixture</title>
<meta charset="utf-8">
<style>
  body { margin: 20px; height: 2600px; }
  #hover-menu { display: none; }
  #hover-wrap:hover #hover-menu { display: block; }
  #scroller { width: 200px; height: 120px; overflow: auto; border: 1px solid #ccc; }
  #scroller-inner { height: 800px; }
  #bottom-target { margin-top: 2000px; }
</style>
<h1>Main Heading</h1>
<label for="email">Email</label>
<input id="email" type="email" required value="init@example.com">
<input id="date" type="date">
<label><input id="agree" type="checkbox" checked> Agree</label>
<button id="disabled-btn" disabled>Locked</button>
<button id="toggle" aria-expanded="false">Menu</button>
<div id="hover-wrap">
  <button id="hover-trigger">Hover me</button>
  <button id="hover-menu" onclick="window.hoverClicked=true">Revealed Action</button>
</div>
<input id="type-target">
<input id="file-single" type="file">
<input id="file-multi" type="file" multiple>
<button id="alert-btn" onclick="alert('boom'); window.afterAlert=true">Alert</button>
<button id="confirm-btn" onclick="window.confirmResult=confirm('proceed?')">Confirm</button>
<button id="prompt-btn" onclick="window.promptResult=prompt('name?')">Prompt</button>
<svg width="40" height="40"><circle id="dot" class="svg-dot" cx="20" cy="20" r="15"/></svg>
<div id="scroller"><div id="scroller-inner">Scrollable content</div></div>
<div id="bottom-target">Bottom Marker</div>
<script>
  window.keyLog = [];
  const t = document.querySelector('#type-target');
  t.addEventListener('keydown', e => window.keyLog.push(e.key));
</script>`;

test("cold-start concurrent nav across two threads preserves both tabs", { timeout: 60000 }, async () => {
  await withBrowser(fixture, async ({ a, b, url }) => {
    await Promise.all([a("nav", url), b("nav", url)]);
    await Promise.all([
      a("wait", "#email", "--state", "visible"),
      b("wait", "#email", "--state", "visible"),
    ]);
    assert.match(await a("status"), /tabs: 1/);
    assert.match(await b("status"), /tabs: 1/);
  });
});

test("enriched snapshots, new primitives, dialogs, CLI parsing, and switch-tab ref preservation", { timeout: 90000 }, async () => {
  await withBrowser(fixture, async ({ a, cliWithEnv, url, temp }) => {
    // AGENT_WEB_SESSION_ID works without CODEX_THREAD_ID; missing both fails.
    await assert.rejects(cliWithEnv({}, "status"), /AGENT_WEB_SESSION_ID/);
    assert.match(
      await cliWithEnv({ AGENT_WEB_SESSION_ID: "custom-agent-1" }, "status"),
      /session: custom-agent-1/,
    );

    // daemon-status reports pipe transport.
    const daemonStatus = await a("daemon-status");
    assert.match(daemonStatus, /transport: pipe/);

    await a("nav", url);
    await a("wait", "#email", "--state", "visible");

    // Enriched snapshot includes header, heading level, value, and AX states.
    const snap = await a("snapshot");
    assert.match(snap, new RegExp(`^# Feature Fixture — ${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(snap, /heading "Main Heading" \[level=1\]/);
    assert.match(snap, /textbox "Email" value="init@example\.com" \[required\]/);
    assert.match(snap, /checkbox "Agree" \[checked\]/);
    assert.match(snap, /button "Locked" \[disabled\]/);
    assert.match(snap, /button "Menu" \[collapsed\]/);

    // Date input is now editable via fill.
    await a("fill", "#date", "2026-11-28");
    assert.equal(await a("get", "value", "#date"), "2026-11-28");

    // CLI `--` stops option parsing so literal `--tab` can be filled.
    await a("fill", "#type-target", "--", "--tab");
    assert.equal(await a("get", "value", "#type-target"), "--tab");

    // Unknown flags are rejected on nav, click, get, find.
    await assert.rejects(a("nav", url, "--bogus"), /Unknown option/);
    await assert.rejects(a("click", "#toggle", "--bogus"), /Unknown option/);
    await assert.rejects(a("get", "value", "#email", "--bogus"), /Unknown option/);
    await assert.rejects(a("find", "role", "button", "ref", "--bogus"), /Unknown option/);

    // eval handles primitive arrays, null arrays, and nested objects without crashing.
    assert.equal(await a("eval", '[null, "ok", 7]'), "null\nok\n7");
    assert.equal(await a("eval", "({ a: { b: 1 } })"), 'a: {"b":1}');

    // type appends character-by-character with real keydown events and Unicode support.
    await a("fill", "#type-target", "hi ");
    await a("type", "#type-target", "ab🚀");
    assert.equal(await a("get", "value", "#type-target"), "hi ab🚀");
    const keys = JSON.parse(await a("eval", "JSON.stringify(window.keyLog)"));
    assert.deepEqual(keys, ["a", "b"]);

    // hover reveals menu item.
    await a("hover", "#hover-trigger");
    await a("click", "#hover-menu");
    assert.equal(await a("eval", "window.hoverClicked"), "true");

    // scroll window and container and element.
    const scrolledDown = await a("scroll", "down", "400");
    assert.match(scrolledDown, /Scrolled \(0, 400/);
    const scrolledTop = await a("scroll", "top");
    assert.match(scrolledTop, /Scrolled \(0, 0/);
    const scrolledBox = await a("scroll", "#scroller", "down", "150");
    assert.match(scrolledBox, /Scrolled \(0, 150/);
    await a("scroll", "#bottom-target");
    assert.ok(Number(await a("eval", "window.scrollY")) > 500);
    await a("scroll", "top");

    // upload sets real files and validates constraints.
    const file1 = join(temp, "one.txt");
    const file2 = join(temp, "two.txt");
    await writeFile(file1, "hello");
    await writeFile(file2, "world");
    await a("upload", "#file-single", file1);
    assert.equal(await a("eval", "document.querySelector('#file-single').files[0].name"), "one.txt");
    await assert.rejects(a("upload", "#file-single", file1, file2), /multiple/);
    await a("upload", "#file-multi", file1, file2);
    assert.equal(await a("eval", "document.querySelector('#file-multi').files.length"), "2");
    await assert.rejects(a("upload", "#email", file1), /file input/);
    await assert.rejects(a("upload", "#file-single", join(temp, "missing.txt")), /File not found/);

    // JS dialogs: auto-dismiss prevents hangs; `dialog next accept` accepts confirm & prompt.
    const alertOut = await a("click", "#alert-btn");
    assert.match(alertOut, /Dialog \(alert\) auto-dismissed: "boom"/);
    assert.equal(await a("eval", "window.afterAlert"), "true");

    const confirmDismissOut = await a("click", "#confirm-btn");
    assert.match(confirmDismissOut, /Dialog \(confirm\) auto-dismissed: "proceed\?"/);
    assert.equal(await a("eval", "window.confirmResult"), "false");

    await a("dialog", "next", "accept");
    const confirmAcceptOut = await a("click", "#confirm-btn");
    assert.match(confirmAcceptOut, /Dialog \(confirm\) accepted: "proceed\?"/);
    assert.equal(await a("eval", "window.confirmResult"), "true");

    await a("dialog", "next", "accept", "Alice");
    const promptOut = await a("click", "#prompt-btn");
    assert.match(promptOut, /Dialog \(prompt\) accepted: "name\?"/);
    assert.equal(await a("eval", "window.promptResult"), "Alice");

    // switch-tab preserves per-tab snapshot refs, and leading `--tab` works before command.
    const tab1 = (await a("list-tabs")).split(/\s+/)[2];
    await a("snapshot");
    const emailRef = await a("find", "role", "textbox", "ref", "--name", "Email");
    await a("nav", url, "--new");
    await a("wait", "#email", "--state", "visible");
    await a("snapshot");
    assert.equal(await a("--tab", tab1, "get", "value", emailRef), "init@example.com");
    await a("switch-tab", tab1);
    assert.equal(await a("get", "value", emailRef), "init@example.com");

    // PICK_SCRIPT handles SVG elements without crashing on SVGAnimatedString className.
    const svgInfo = await a(
      "eval",
      `(() => {
        const p = (${PICK_SCRIPT})("pick svg");
        const dot = document.querySelector("#dot");
        const r = dot.getBoundingClientRect();
        dot.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
        return p;
      })()`,
    );
    assert.match(svgInfo, /tag: circle/);
    assert.match(svgInfo, /class: svg-dot/);

    await a("close-session");
  });
});

test("idle timer pauses while an RPC is in flight and exits after idle", { timeout: 30000 }, async () => {
  await withBrowser(
    fixture,
    async ({ a, url, daemonExit }) => {
      await a("nav", url);
      await a("wait", "#email", "--state", "visible");
      // 700ms sleep inside eval exceeds the 400ms idle timeout — daemon must stay alive.
      const res = await a("eval", "new Promise(r => setTimeout(() => r('survived'), 700))");
      assert.equal(res, "survived");
      // Once idle, daemon exits on its own within a couple seconds.
      const exited = await Promise.race([
        daemonExit.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 4000)),
      ]);
      assert.equal(exited, true);
    },
    { extraEnv: { AGENT_WEB_IDLE_TIMEOUT_MS: "400" } },
  );
});
