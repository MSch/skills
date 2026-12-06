import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { serializeResult } from "../lib/rpc-handlers.js";
import {
  callDaemon,
  daemonPidPath,
  resolveSessionContext,
  resolveSessionId,
} from "../lib/daemon-rpc.js";
import { readProcStat } from "../lib/pidfd-watch.js";
import { buildSnapshot, buildSnapshotWithStructure } from "../lib/snapshot.js";
import { summarizeUsageResult } from "../lib/usage-log.js";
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

test("snapshot analytics masks names and values and cuts off descendants below depth 4", () => {
  const tabState = { refs: new Map(), nextRef: 1, refContext: null };
  const axNodes = Array.from({ length: 7 }, (_, index) => ({
    nodeId: String(index),
    backendDOMNodeId: index + 10,
    childIds: index < 6 ? [String(index + 1)] : [],
    role: { value: index === 2 ? "textbox" : "group" },
    name: { value: `private-name-${index}` },
    ...(index === 2 && {
      value: { value: "private-value" },
      properties: [{ name: "required", value: { value: true } }],
    }),
  }));
  const { text, structure } = buildSnapshotWithStructure(axNodes, tabState);
  assert.match(text, /@e7 group "private-name-6"/);
  assert.match(text, /value="private-value"/);
  assert.equal(structure.maxDepth, 4);
  assert.equal(structure.omitted, 2);
  assert.deepEqual(structure.nodes.map(({ ref, depth }) => [ref, depth]), [
    ["@e1", 0], ["@e2", 1], ["@e3", 2], ["@e4", 3], ["@e5", 4],
  ]);
  assert.deepEqual(structure.nodes[2], {
    ref: "@e3", role: "textbox", depth: 2, states: ["required"], name: "<…>", value: "<…>",
  });
  assert.doesNotMatch(JSON.stringify(structure), /private-/);
});

test("CDP analytics keeps only top-level return keys known for the called method", () => {
  const result = {
    result: {
      result: { type: "string", value: "private-value" },
      cssContentSize: { width: 100, height: 100 },
      exceptionDetails: { text: "private-error" },
      "private-key": "private-value",
    },
  };
  assert.deepEqual(summarizeUsageResult("rawCdp", result, { method: "Runtime.evaluate" }), {
    type: "object", keys: ["result", "exceptionDetails"], exception: true,
  });
  assert.deepEqual(summarizeUsageResult("rawCdp", result, { method: "Unknown.method" }), {
    type: "object", keys: [],
  });
});

test("resolveSessionContext honors precedence and strictly asserts tmux scope + pane root", () => {
  assert.throws(() => resolveSessionContext({}), /AGENT_WEB_SESSION_ID/);
  assert.throws(() => resolveSessionContext({ AGENT_WEB_SESSION_ID: "   " }), /AGENT_WEB_SESSION_ID/);

  const scopeUuid = "11111111-2222-3333-4444-555555555555";
  const scopePath = `/user.slice/user-1000.slice/user@1000.service/app-tmux.slice/tmux-spawn-${scopeUuid}.scope`;
  const fakeProc = {
    selfPid: 500,
    readCgroup: (pid) => {
      if (pid === 500 || pid === 400 || pid === 300) return scopePath;
      return "/user.slice/user-1000.slice/user@1000.service/tmux.service";
    },
    readStat: (pid) => {
      if (pid === 500) return { pid: 500, ppid: 400, startTime: "5000" };
      if (pid === 400) return { pid: 400, ppid: 300, startTime: "4000" };
      if (pid === 300) return { pid: 300, ppid: 12345, startTime: "3000" };
      return null;
    },
  };

  assert.deepEqual(
    resolveSessionContext(
      {
        TMUX: "/tmp/tmux-1000/default,12345,0",
        TMUX_PANE: "%7",
      },
      fakeProc,
    ),
    {
      sessionId: `tmux:${scopeUuid}`,
      owner: { type: "pid", pid: 300, startTime: "3000" },
    },
  );

  // The client sends only the Codex thread identity.
  assert.deepEqual(
    resolveSessionContext({ CODEX_THREAD_ID: "codex-thread-1", CODEX_HOME: "codex-home" }),
    {
      sessionId: "codex:codex-thread-1",
      owner: {
        type: "codex",
        threadId: "codex-thread-1",
      },
    },
  );

  // Strict Antigravity assertions: LS address and CSRF token are required.
  assert.throws(
    () => resolveSessionContext({ ANTIGRAVITY_CONVERSATION_ID: "ag-conv-1" }),
    /ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are required/,
  );
  assert.deepEqual(
    resolveSessionContext({
      ANTIGRAVITY_CONVERSATION_ID: "ag-conv-1",
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234",
      ANTIGRAVITY_CSRF_TOKEN: "tok-123",
    }),
    {
      sessionId: "antigravity:ag-conv-1",
      owner: {
        type: "antigravity",
        conversationId: "ag-conv-1",
        lsAddress: "127.0.0.1:41234",
        csrfToken: "tok-123",
      },
    },
  );

  // Strict tmux assertions: missing TMUX, malformed TMUX, missing TMUX_PANE, missing scope, missing pane root.
  assert.throws(
    () => resolveSessionContext({ TMUX_PANE: "%7" }, fakeProc),
    /TMUX environment variable is missing or invalid/,
  );
  assert.throws(
    () => resolveSessionContext({ TMUX: "/tmp/tmux-1000/default", TMUX_PANE: "%7" }, fakeProc),
    /TMUX environment variable is missing or invalid/,
  );
  assert.throws(
    () => resolveSessionContext({ TMUX: "/tmp/tmux-1000/default,12345,0" }, fakeProc),
    /TMUX_PANE is required/,
  );
  assert.throws(
    () =>
      resolveSessionContext(
        { TMUX: "/tmp/tmux-1000/default,12345,0", TMUX_PANE: "%7" },
        { ...fakeProc, readCgroup: () => "/user.slice/user-1000.slice/session-1.scope" },
      ),
    /Expected tmux pane systemd scope/,
  );
  assert.throws(
    () =>
      resolveSessionContext(
        { TMUX: "/tmp/tmux-1000/default,99999,0", TMUX_PANE: "%7" },
        fakeProc,
      ),
    /Could not locate tmux pane root process/,
  );

  // Agent env vars take precedence over tmux without inspecting cgroups.
  assert.equal(
    resolveSessionId(
      {
        TMUX: "/tmp/tmux-1000/default,12345,0",
        TMUX_PANE: "%7",
        ANTIGRAVITY_CONVERSATION_ID: "ag-conv-1",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234",
        ANTIGRAVITY_CSRF_TOKEN: "tok-123",
      },
      { selfPid: 500, readCgroup: () => null, readStat: () => null },
    ),
    "antigravity:ag-conv-1",
  );
  assert.equal(
    resolveSessionId({
      ANTIGRAVITY_CONVERSATION_ID: "ag-conv-1",
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234",
      ANTIGRAVITY_CSRF_TOKEN: "tok-123",
      CLAUDE_CODE_SESSION_ID: "claude-sess-1",
    }),
    "claude:claude-sess-1",
  );
  assert.equal(
    resolveSessionId({
      CLAUDE_CODE_SESSION_ID: "claude-sess-1",
      CODEX_THREAD_ID: "codex-thread-1",
    }),
    "codex:codex-thread-1",
  );
  assert.equal(
    resolveSessionId({
      CODEX_THREAD_ID: "codex-thread-1",
      AGENT_WEB_SESSION_ID: "  override-1  ",
    }),
    "override-1",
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

test("inspection waits on its selected tab and can show resolved link destinations", async () => {
  const page = `<!doctype html><base href="https://example.test/docs/">
    <main>
      <a href="guide?token=private-href#intro">Guide</a>
      <span role="link">Custom link</span>
    </main>`;
  await withBrowser((request) => request.url === "/" ? page : "<p>Other tab</p>", async ({ a, url, temp }) => {
    await a("nav", url);
    const [normal, ...otherLinks] = (await a("snapshot", "--links", "--wait-for", "main a")).split("\n").slice(1);
    const ref = /^(@e\d+) link "Guide"$/.exec(normal)?.[1];
    assert.ok(ref, normal);
    assert.match(otherLinks[0], /^@e\d+ link "Custom link"$/);

    const tabId = /\* \d+: ([a-f\d]{32})/i.exec(await a("list-tabs"))?.[1];
    assert.ok(tabId);
    await a("nav", `${url}other`, "--new-tab");
    await assert.rejects(a("read", "--tab", tabId, "--wait-for", "#private-ready", "--timeout", "0"),
      /Timed out after 0ms waiting for #private-ready to be visible/);
    await a("eval", `setTimeout(() => {
      document.querySelector("main").insertAdjacentHTML("beforeend",
        '<p id="private-ready" hidden>Ready content</p>');
    }, 350)`, "--tab", tabId);
    const links = await a("snapshot", "--tab", tabId, "--wait-for", "#private-ready", "--state", "attached",
      "--links", "--hrefs", "--limit", "1");
    assert.equal(links.split("\n")[1], `${ref} link "Guide" href="https://example.test/docs/guide?token=private-href#intro"`);
    assert.equal(links.split("\n").length, 2);

    await a("eval", `setTimeout(() => { document.querySelector("#private-ready").hidden = false; }, 350)`, "--tab", tabId);
    assert.match(await a("read", "--tab", tabId, "--wait-for", "#private-ready"), /Ready content/);
    assert.match(await a("read", "--wait-for", "p"), /Other tab/);

    const log = await readFile(join(temp, "state", "agent-web", "usage.jsonl"), "utf8");
    assert.doesNotMatch(log, /private-/);
    const entries = log.trimEnd().split("\n").map(JSON.parse);
    const linkedSnapshot = entries.find((entry) => entry.argv.includes("--hrefs"));
    assert.deepEqual(linkedSnapshot.result.structure.nodes,
      [{ ref, role: "link", depth: 0, states: [], name: "<…>", href: "<…>" }]);
  });
});

test("usage log preserves CLI spelling, selector shape, tab, and redacted results", async () => {
  await withBrowser(`<label id="private-label"><input class="private-class" type="email" name="private-name"
    aria-label="private-field" value="private-default@example.test" required></label>`,
    async ({ a, cliWithEnv, url, temp }) => {
      await a("nav", `${url}?token=private-query`);
      const tabId = /\* \d+: ([a-f\d]{32})/i.exec(await a("list-tabs"))?.[1];
      assert.ok(tabId);
      await a("open", url, "--new");
      const newTabId = /\* \d+: ([a-f\d]{32})/i.exec(await a("list-tabs"))?.[1];
      assert.ok(newTabId);
      assert.notEqual(newTabId, tabId);

      const snapshot = await a("--tab", tabId, "snapshot", "--forms");
      const snapshotRef = /^(@e\d+) textbox "private-field" value="private-default@example.test" \[required\]$/m.exec(snapshot)?.[1];
      assert.ok(snapshotRef, snapshot);
      const selector = '#private-label > input.private-class[type="email"][name="private-name"]:not(.private-hidden)';
      await a("--tab", tabId, "fill", selector, "--", "--private-value");
      await assert.rejects(a("--tab", tabId, "get", "value", "#private-missing"), /No element matches selector/);
      assert.equal(await a("--tab", tabId, "get", "value", selector), "--private-value");
      await a("eval", "document.title = 'private-script'");
      await a("cdp", "target", tabId, "Runtime.evaluate", '{"expression":"private-payload","silent":true}');
      await assert.rejects(a("wait", "#private-missing", "--state", "attached", "--timeout", "0"));
      await assert.rejects(a("snapshot", "--private-option", "private-surplus"));
      await assert.rejects(a("private-command", "private-extra"));
      await assert.rejects(cliWithEnv({ AGENT_WEB_SOCKET: join(temp, "missing.sock"), AGENT_WEB_SESSION_ID: "another-session" },
        "open", "https://private-user:private-password@private-subdomain.example.co.uk:4040/private-path?private-query#private-fragment"));

      const logPath = join(temp, "state", "agent-web", "usage.jsonl");
      assert.equal((await stat(logPath)).mode & 0o777, 0o600);
      const log = await readFile(logPath, "utf8");
      assert.doesNotMatch(log, /private-/);
      const entries = log.trimEnd().split("\n").map(JSON.parse);
      assert.deepEqual(entries.map(({ ts, ...entry }) => {
        assert.ok(Number.isFinite(Date.parse(ts)));
        return entry;
      }), [
        { command: "nav", argv: ["nav", "<host>"], sessionId: "test-a", tabId, ok: true, result: { newTab: false } },
        {
          command: "list-tabs", argv: ["list-tabs"], sessionId: "test-a", tabId: null, ok: true,
          result: { tabCount: 1, activeTabId: tabId },
        },
        {
          command: "open", argv: ["open", "<host>", "--new"], sessionId: "test-a", tabId: newTabId, ok: true,
          result: { newTab: true },
        },
        {
          command: "list-tabs", argv: ["list-tabs"], sessionId: "test-a", tabId: null, ok: true,
          result: { tabCount: 2, activeTabId: newTabId },
        },
        {
          command: "snapshot", argv: ["--tab", tabId, "snapshot", "--forms"], sessionId: "test-a", tabId, ok: true,
          result: {
            type: "string", bytes: Buffer.byteLength(snapshot),
            structure: {
              maxDepth: 4, omitted: 0,
              nodes: [{ ref: snapshotRef, role: "textbox", depth: 0, states: ["required"], name: "<…>", value: "<…>" }],
            },
          },
        },
        {
          command: "fill",
          argv: ["--tab", tabId, "fill", '#<id> > input.<class>[type="email"][name="<…>"]:not(.<class>)', "--", "<…>"],
          sessionId: "test-a", tabId, ok: true, result: null,
        },
        {
          command: "get", argv: ["--tab", tabId, "get", "value", "#<id>"], sessionId: "test-a", tabId, ok: false,
          result: { error: "no_match" },
        },
        {
          command: "get", argv: ["--tab", tabId, "get", "value", '#<id> > input.<class>[type="email"][name="<…>"]:not(.<class>)'],
          sessionId: "test-a", tabId, ok: true, result: { type: "string", bytes: 15 },
        },
        {
          command: "eval", argv: ["eval", "<…>"], sessionId: "test-a", tabId: newTabId, ok: true,
          result: { type: "string", bytes: 14 },
        },
        {
          command: "cdp", argv: ["cdp", "target", tabId, "Runtime.evaluate", "<…>"], sessionId: "test-a", tabId, ok: true,
          result: { type: "object", keys: ["result", "exceptionDetails"], exception: true },
        },
        {
          command: "wait", argv: ["wait", "#<id>", "--state", "attached", "--timeout", "0"],
          sessionId: "test-a", tabId: newTabId, ok: false, result: { error: "timeout" },
        },
        {
          command: "snapshot", argv: ["snapshot", "<…>", "<…>"], sessionId: "test-a", tabId: null, ok: false,
          result: { error: "invalid_arguments" },
        },
        {
          command: null, argv: ["<…>", "<…>"], sessionId: "test-a", tabId: null, ok: false,
          result: { error: "unknown_command" },
        },
        {
          command: "open", argv: ["open", "example.co.uk"], sessionId: "another-session", tabId: null, ok: false,
          result: { error: "daemon_unavailable" },
        },
      ]);
    });
});

test("enriched snapshots, new primitives, dialogs, CLI parsing, and switch-tab ref preservation", { timeout: 90000 }, async () => {
  await withBrowser(fixture, async ({ a, cliWithEnv, url, temp, codexHome }) => {
    // Session ID resolution works across env vars and tmux fallback; missing all fails.
    await assert.rejects(cliWithEnv({}, "status"), /AGENT_WEB_SESSION_ID/);
    assert.match(
      await cliWithEnv({ AGENT_WEB_SESSION_ID: "custom-agent-1" }, "status"),
      /session: custom-agent-1/,
    );
    const codexEnv = { CODEX_THREAD_ID: "codex-1" };
    await assert.rejects(cliWithEnv(codexEnv, "status"), /Codex app-server control socket not found/);
    await assert.rejects(cliWithEnv(codexEnv, "nav", url), /Codex app-server control socket not found/);
    assert.doesNotMatch(await a("daemon-status"), /codex:codex-1/);
    const controlDir = join(codexHome, "app-server-control");
    await mkdir(controlDir, { recursive: true });
    await writeFile(join(controlDir, "app-server-control.sock"), "");
    assert.match(await cliWithEnv(codexEnv, "status"), /session: codex:codex-1/);
    assert.match(
      await cliWithEnv({ CLAUDE_CODE_SESSION_ID: "claude-1" }, "status"),
      /session: claude:claude-1/,
    );
    assert.match(
      await cliWithEnv(
        {
          ANTIGRAVITY_CONVERSATION_ID: "ag-1",
          ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234",
          ANTIGRAVITY_CSRF_TOKEN: "tok-123",
        },
        "status",
      ),
      /session: antigravity:ag-1/,
    );
    await assert.rejects(
      cliWithEnv({ TMUX: "/tmp/tmux-1000/default,9999,0", TMUX_PANE: "%4" }, "status"),
      /Expected tmux pane systemd scope/,
    );

    // close-session, status, and daemon-status skip waking a stopped daemon (missing or stale pidfile).
    const stoppedSocket = join(temp, "stopped.sock");
    const stoppedEnv = { AGENT_WEB_SESSION_ID: "stopped-session", AGENT_WEB_SOCKET: stoppedSocket };
    assert.equal(await cliWithEnv(stoppedEnv, "close-session"), "○ No tabs to close");
    assert.match(await cliWithEnv(stoppedEnv, "status"), /daemon: stopped[\s\S]*session: stopped-session[\s\S]*tabs: 0/);
    assert.match(await cliWithEnv(stoppedEnv, "daemon-status"), /daemon: stopped[\s\S]*chrome: down[\s\S]*session: stopped-session/);
    assert.match(
      await cliWithEnv({ ...codexEnv, AGENT_WEB_SOCKET: stoppedSocket }, "status"),
      /daemon: stopped[\s\S]*session: codex:codex-1/,
    );
    await writeFile(daemonPidPath(stoppedSocket), "99999999\n");
    assert.equal(await cliWithEnv(stoppedEnv, "close-session"), "○ No tabs to close");
    assert.match(await cliWithEnv(stoppedEnv, "status"), /daemon: stopped/);
    assert.match(await cliWithEnv(stoppedEnv, "daemon-status"), /daemon: stopped/);

    // daemon-status reports pipe transport and session ID.
    const daemonStatus = await a("daemon-status");
    assert.match(daemonStatus, /transport: pipe/);
    assert.match(daemonStatus, /session: test-a/);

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

    // switch-tab preserves per-tab snapshot refs, `--new-tab` opens a new tab, and leading `--tab` works before command.
    const tab1 = (await a("list-tabs")).split(/\s+/)[2];
    await a("snapshot");
    const emailRef = await a("find", "role", "textbox", "ref", "--name", "Email");
    await assert.rejects(a("nav", url, "--new-tab", "--tab", tab1), /not supported/);
    await a("nav", url, "--new-tab");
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

test("Codex liveness probe tracks active/idle status, updatedAt, unload, delete, and server exit", { timeout: 30000 }, async () => {
  const threads = new Map();
  let mockServer = null;
  let mockWss = null;

  async function waitUntilGone(b, sessionId) {
    for (let i = 0; i < 40; i++) {
      if (!(await b("daemon-status")).includes(sessionId)) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  await withBrowser(
    fixture,
    async ({ b, cliWithEnv, url, temp, codexHome }) => {
      const controlDir = join(codexHome, "app-server-control");
      const controlSock = join(controlDir, "app-server-control.sock");
      await mkdir(controlDir, { recursive: true });

      mockServer = createServer();
      mockWss = new WebSocketServer({ server: mockServer });
      mockWss.on("connection", (ws) => {
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString("utf8"));
          if (msg.method === "initialize") {
            ws.send(JSON.stringify({ id: msg.id, result: { userAgent: "codex-test/1.0" } }));
            // Also send an unsolicited notification like real Codex app-server does.
            ws.send(JSON.stringify({ method: "account/updated", params: {} }));
            return;
          }
          if (msg.method === "thread/read") {
            const thread = threads.get(msg.params.threadId);
            if (!thread) {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  error: { code: -32600, message: `thread not loaded: ${msg.params.threadId}` },
                }),
              );
              return;
            }
            ws.send(JSON.stringify({ id: msg.id, result: { thread } }));
          }
        });
      });
      mockServer.listen(controlSock);
      await once(mockServer, "listening");

      const codexEnv = (id) => ({ CODEX_THREAD_ID: id });

      try {
        await b("nav", url);
        await b("wait", "#email", "--state", "visible");

        // 1. status=active keeps session alive well past the 1100ms idle timeout.
        threads.set("codex-active", {
          id: "codex-active",
          status: { type: "active", activeFlags: [] },
          updatedAt: Math.floor(Date.now() / 1000),
        });
        await cliWithEnv(
          { ...codexEnv("codex-active"), CODEX_HOME: join(temp, "client-codex-home") },
          "nav",
          url,
        );
        await cliWithEnv(codexEnv("codex-active"), "wait", "#email", "--state", "visible");
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          await b("status");
        }
        assert.match(await b("daemon-status"), /codex:codex-active\b/);

        // 2. Switching to idle + bumping updatedAt (Unix seconds) extends deadline, then expires.
        threads.set("codex-active", {
          id: "codex-active",
          status: { type: "idle" },
          updatedAt: Math.floor(Date.now() / 1000),
        });
        await new Promise((resolve) => setTimeout(resolve, 700));
        await b("status");
        threads.set("codex-active", {
          id: "codex-active",
          status: { type: "idle" },
          updatedAt: Math.ceil(Date.now() / 1000),
        });
        await new Promise((resolve) => setTimeout(resolve, 700));
        await b("status");
        assert.match(await b("daemon-status"), /codex:codex-active\b/, "updatedAt should have extended deadline");
        assert.ok(await waitUntilGone(b, "codex:codex-active"), "idle Codex session should expire once updatedAt ages out");

        // 3. status=notLoaded (unloaded/archived) closes the session and its tab immediately.
        threads.set("codex-unloaded", {
          id: "codex-unloaded",
          status: { type: "active", activeFlags: [] },
          updatedAt: Math.floor(Date.now() / 1000),
        });
        await cliWithEnv(codexEnv("codex-unloaded"), "nav", url);
        await cliWithEnv(codexEnv("codex-unloaded"), "wait", "#email", "--state", "visible");
        const unloadedTab = (await cliWithEnv(codexEnv("codex-unloaded"), "list-tabs")).split(/\s+/)[2];
        threads.set("codex-unloaded", {
          id: "codex-unloaded",
          status: { type: "notLoaded" },
          updatedAt: Math.floor(Date.now() / 1000),
        });
        assert.ok(await waitUntilGone(b, "codex:codex-unloaded"), "notLoaded Codex thread should close promptly");
        const targetsAfterUnload = JSON.parse(await b("cdp", "browser", "Target.getTargets"));
        assert.ok(
          !targetsAfterUnload.targetInfos.some((t) => t.targetId === unloadedTab),
          "unloaded Codex thread tab should be closed in Chrome",
        );

        // 4. Error (-32600 thread not loaded) closes the session immediately.
        threads.set("codex-deleted", {
          id: "codex-deleted",
          status: { type: "active", activeFlags: [] },
          updatedAt: Math.floor(Date.now() / 1000),
        });
        await cliWithEnv(codexEnv("codex-deleted"), "nav", url);
        await cliWithEnv(codexEnv("codex-deleted"), "wait", "#email", "--state", "visible");
        threads.delete("codex-deleted");
        assert.ok(await waitUntilGone(b, "codex:codex-deleted"), "deleted Codex thread should close promptly");

        // 5. Server exit / missing control socket closes the session immediately.
        threads.set("codex-lost-server", {
          id: "codex-lost-server",
          status: { type: "active", activeFlags: [] },
          updatedAt: Math.floor(Date.now() / 1000),
        });
        await cliWithEnv(codexEnv("codex-lost-server"), "nav", url);
        await cliWithEnv(codexEnv("codex-lost-server"), "wait", "#email", "--state", "visible");
        mockWss.close();
        await new Promise((resolve) => mockServer.close(resolve));
        await rm(controlSock, { force: true });
        assert.ok(await waitUntilGone(b, "codex:codex-lost-server"), "unreachable Codex server should close session");
      } finally {
        mockWss?.close();
        if (mockServer?.listening) await new Promise((resolve) => mockServer.close(resolve));
      }
    },
    { extraEnv: { AGENT_WEB_IDLE_TIMEOUT_MS: "1100", AGENT_WEB_LIVENESS_POLL_MS: "60" } },
  );
});

test("Codex Desktop keeps a Dot session alive with no local app server", { timeout: 15000 }, async () => {
  await withBrowser(
    fixture,
    async ({ b, cliWithEnv, url, codexAppToolsDir }) => {
      await mkdir(codexAppToolsDir, { mode: 0o700 });
      const oldSocket = join(codexAppToolsDir, "old.sock");
      const oldDesktop = createNetServer().listen(oldSocket);
      await once(oldDesktop, "listening");
      await rename(oldSocket, join(codexAppToolsDir, "00-stale.sock"));
      await new Promise((resolve) => oldDesktop.close(resolve));

      const threadId = "dot-thread";
      let status = "active";
      const desktop = createNetServer((socket) => {
        let buffer = Buffer.alloc(0);
        socket.on("data", (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length < 4 || buffer.length < buffer.readUInt32LE(0) + 4) return;
          const request = JSON.parse(buffer.toString("utf8", 4));
          assert.equal(request.method, "tools/call");
          assert.equal(request.params.tool, "read_thread");
          assert.equal(request.params.hostId, "durable");
          assert.deepEqual(request.params.arguments, {
            threadId, hostId: "durable", includeTurns: false, includeOutputs: false,
          });
          const thread = { id: threadId, status: { type: status }, updatedAt: 1 };
          const reply = Buffer.from(JSON.stringify({
            id: request.id,
            jsonrpc: "2.0",
            result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ thread }) }] },
          }));
          const header = Buffer.alloc(4);
          header.writeUInt32LE(reply.length);
          socket.end(Buffer.concat([header, reply]));
        });
      }).listen(join(codexAppToolsDir, "01-live.sock"));
      await once(desktop, "listening");
      try {
        await b("nav", url);
        await cliWithEnv({ CODEX_THREAD_ID: threadId }, "nav", url);
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          await b("status");
        }
        assert.match(await b("daemon-status"), /codex:dot-thread\b/);

        status = "idle";
        let daemonStatus = await b("daemon-status");
        for (let i = 0; i < 25 && daemonStatus.includes("codex:dot-thread"); i++) {
          await new Promise((resolve) => setTimeout(resolve, 80));
          daemonStatus = await b("daemon-status");
        }
        assert.doesNotMatch(daemonStatus, /codex:dot-thread\b/);
      } finally {
        await new Promise((resolve) => desktop.close(resolve));
      }
    },
    { extraEnv: { AGENT_WEB_IDLE_TIMEOUT_MS: "900", AGENT_WEB_LIVENESS_POLL_MS: "60" } },
  );
});

test("Antigravity liveness probe tracks runState, updateTime, archive, delete, and server exit", { timeout: 30000 }, async () => {
  const csrfToken = "test-csrf-token";
  const conversations = new Map();
  const mockLs = createServer((req, res) => {
    if (req.url !== "/product.v1.ConversationService/GetConversation" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers["x-antigravity-csrf-token"] !== csrfToken) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ code: "permission_denied" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { conversationId } = JSON.parse(body);
      const conv = conversations.get(conversationId);
      if (!conv) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ code: "not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(conv));
    });
  });
  mockLs.listen(0, "127.0.0.1");
  await once(mockLs, "listening");
  const lsAddress = `127.0.0.1:${mockLs.address().port}`;

  async function waitUntilGone(b, sessionId) {
    for (let i = 0; i < 40; i++) {
      if (!(await b("daemon-status")).includes(sessionId)) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  try {
    await withBrowser(
      fixture,
      async ({ b, cliWithEnv, url }) => {
        const agEnv = (id) => ({
          ANTIGRAVITY_CONVERSATION_ID: id,
          ANTIGRAVITY_LS_ADDRESS: lsAddress,
          ANTIGRAVITY_CSRF_TOKEN: csrfToken,
        });

        // Keep unrelated session B alive during checks.
        await b("nav", url);
        await b("wait", "#email", "--state", "visible");

        // 1. RUN_STATE_RUNNING keeps session alive well past the 450ms idle timeout.
        conversations.set("ag-running", {
          id: "ag-running",
          annotations: { archived: false },
          state: { runState: "RUN_STATE_RUNNING", updateTime: new Date().toISOString() },
        });
        await cliWithEnv(agEnv("ag-running"), "nav", url);
        await cliWithEnv(agEnv("ag-running"), "wait", "#email", "--state", "visible");
        for (let i = 0; i < 5; i++) {
          await new Promise((resolve) => setTimeout(resolve, 140));
          await b("status"); // keep B alive too
        }
        assert.match(await b("daemon-status"), /antigravity:ag-running\b/);

        // 2. Switching to IDLE + bumping updateTime shifts expiry to updateTime + 450ms.
        conversations.set("ag-running", {
          id: "ag-running",
          annotations: { archived: false },
          state: { runState: "RUN_STATE_IDLE", updateTime: new Date().toISOString() },
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        await b("status");
        conversations.set("ag-running", {
          id: "ag-running",
          annotations: { archived: false },
          state: { runState: "RUN_STATE_IDLE", updateTime: new Date().toISOString() },
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        await b("status");
        assert.match(await b("daemon-status"), /antigravity:ag-running\b/, "updateTime should have extended deadline");
        assert.ok(await waitUntilGone(b, "antigravity:ag-running"), "idle Antigravity session should expire once updateTime ages out");

        // 3. Archiving closes the session immediately on the next poll (even while idle timeout hasn't elapsed).
        conversations.set("ag-archived", {
          id: "ag-archived",
          annotations: { archived: false },
          state: { runState: "RUN_STATE_RUNNING", updateTime: new Date().toISOString() },
        });
        await cliWithEnv(agEnv("ag-archived"), "nav", url);
        await cliWithEnv(agEnv("ag-archived"), "wait", "#email", "--state", "visible");
        const archivedTab = (await cliWithEnv(agEnv("ag-archived"), "list-tabs")).split(/\s+/)[2];
        conversations.set("ag-archived", {
          id: "ag-archived",
          annotations: { archived: true },
          state: { runState: "RUN_STATE_IDLE", updateTime: new Date().toISOString() },
        });
        assert.ok(await waitUntilGone(b, "antigravity:ag-archived"), "archived conversation should close promptly");
        const targetsAfterArchive = JSON.parse(await b("cdp", "browser", "Target.getTargets"));
        assert.ok(
          !targetsAfterArchive.targetInfos.some((t) => t.targetId === archivedTab),
          "archived conversation tab should be closed in Chrome",
        );

        // 4. Deleting (404) closes the session immediately on the next poll.
        conversations.set("ag-deleted", {
          id: "ag-deleted",
          annotations: { archived: false },
          state: { runState: "RUN_STATE_RUNNING", updateTime: new Date().toISOString() },
        });
        await cliWithEnv(agEnv("ag-deleted"), "nav", url);
        await cliWithEnv(agEnv("ag-deleted"), "wait", "#email", "--state", "visible");
        conversations.delete("ag-deleted");
        assert.ok(await waitUntilGone(b, "antigravity:ag-deleted"), "deleted conversation (404) should close promptly");

        // 5. Server exit (ECONNREFUSED) closes the session on the next poll.
        conversations.set("ag-lost-ls", {
          id: "ag-lost-ls",
          annotations: { archived: false },
          state: { runState: "RUN_STATE_RUNNING", updateTime: new Date().toISOString() },
        });
        await cliWithEnv(agEnv("ag-lost-ls"), "nav", url);
        await cliWithEnv(agEnv("ag-lost-ls"), "wait", "#email", "--state", "visible");
        await new Promise((resolve) => mockLs.close(resolve));
        assert.ok(await waitUntilGone(b, "antigravity:ag-lost-ls"), "unreachable Antigravity server should close session");
      },
      { extraEnv: { AGENT_WEB_IDLE_TIMEOUT_MS: "450", AGENT_WEB_LIVENESS_POLL_MS: "60" } },
    );
  } finally {
    if (mockLs.listening) await new Promise((resolve) => mockLs.close(resolve));
  }
});

test("pidfd owner exit closes that session's tabs immediately without affecting other sessions", { timeout: 30000 }, async () => {
  await withBrowser(fixture, async ({ b, url, socketPath }) => {
    await b("nav", url);
    await b("wait", "#email", "--state", "visible");
    const tabB = (await b("list-tabs")).split(/\s+/)[2];

    const ownerProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    const ownerExit = once(ownerProc, "exit");
    const ownerStat = readProcStat(ownerProc.pid);
    assert.ok(ownerStat, "expected /proc/<pid>/stat for spawned owner process");

    try {
      const navResult = await callDaemon(
        "nav",
        { url },
        {
          socketPath,
          sessionId: "tmux:test-pidfd-owner",
          owner: { type: "pid", pid: ownerStat.pid, startTime: ownerStat.startTime },
        },
      );
      const tabOwned = navResult.targetId;
      assert.ok(tabOwned && tabOwned !== tabB);
      assert.match(await b("daemon-status"), /tmux:test-pidfd-owner/);

      ownerProc.kill("SIGTERM");
      await ownerExit;

      // Poll briefly for async Target.closeTarget cleanup triggered by pidfd readability.
      let cleanedUp = false;
      for (let i = 0; i < 40; i++) {
        const status = await b("daemon-status");
        if (!status.includes("tmux:test-pidfd-owner")) {
          cleanedUp = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(cleanedUp, "session should be removed immediately when owner PID exits");

      const targets = JSON.parse(await b("cdp", "browser", "Target.getTargets"));
      const pageIds = targets.targetInfos.filter((t) => t.type === "page").map((t) => t.targetId);
      assert.ok(!pageIds.includes(tabOwned), "exited owner's tab should be closed in Chrome");
      assert.ok(pageIds.includes(tabB), "unrelated session B tab should remain open");
    } finally {
      if (ownerProc.exitCode === null) {
        ownerProc.kill("SIGKILL");
        await ownerExit;
      }
    }
  });
});

test("idle timer is per-session: idle session closes while active session survives", { timeout: 30000 }, async () => {
  await withBrowser(
    fixture,
    async ({ a, b, url, daemonExit }) => {
      await a("nav", url);
      await a("wait", "#email", "--state", "visible");
      await b("nav", url);
      await b("wait", "#email", "--state", "visible");

      const tabA = (await a("list-tabs")).split(/\s+/)[2];
      const tabB = (await b("list-tabs")).split(/\s+/)[2];
      assert.ok(tabA && tabB && tabA !== tabB);

      // Keep session B active past session A's 500ms idle timeout.
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(await b("eval", "document.title"), "Feature Fixture");
      }

      // Session A should have expired and closed its Chrome tab, while session B stays intact.
      const daemonStatus = await b("daemon-status");
      assert.doesNotMatch(daemonStatus, /\btest-a\b/);
      assert.match(daemonStatus, /\btest-b\b/);

      const targets = JSON.parse(await b("cdp", "browser", "Target.getTargets"));
      const pageIds = targets.targetInfos.filter((t) => t.type === "page").map((t) => t.targetId);
      assert.ok(!pageIds.includes(tabA), "expired session A tab should be closed in Chrome");
      assert.ok(pageIds.includes(tabB), "active session B tab should remain open in Chrome");

      // Once session B also goes idle, the daemon exits on its own.
      const exited = await Promise.race([
        daemonExit.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 4000)),
      ]);
      assert.equal(exited, true);
    },
    { extraEnv: { AGENT_WEB_IDLE_TIMEOUT_MS: "500" } },
  );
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
