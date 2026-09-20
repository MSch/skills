import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { keyDescription } from "../lib/interactions.js";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = `<!doctype html><meta charset="utf-8">
<style>body {margin:20px} #cover {position:fixed;inset:0;background:white;z-index:10} #far {margin-top:1500px}</style>
<input id="text"><input id="readonly" readonly><input id="box" type="checkbox">
<input id="blocked-box" type="checkbox" onclick="event.preventDefault()">
<select id="select"><option value="a">A</option><option value="b">B</option><option disabled value="c">C</option></select>
<div id="editable" contenteditable>old</div><button id="disabled" disabled>Disabled</button>
<button id="far" onclick="window.clicked=(window.clicked||0)+1">Far</button>
<script>
const input = document.querySelector('#text');
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
let tracked = '';
Object.defineProperty(input, 'value', {
 get() { return nativeValue.get.call(this); },
 set(v) { tracked = v; nativeValue.set.call(this, v); }
});
input.addEventListener('input', () => {
 const current = nativeValue.get.call(input);
 if (current !== tracked) { window.controlledValue = current; tracked = current; }
 nativeValue.set.call(input, window.controlledValue || '');
});
input.addEventListener('keydown', e => { window.lastKey = e.key; window.ctrl = e.ctrlKey; });
</script>`;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("keyboard chord validation", () => {
  assert.equal(keyDescription("Control+a").modifiers, 2);
  assert.equal(keyDescription("Shift+a").text, "A");
  assert.equal(keyDescription("Enter").text, "\r");
  assert.throws(() => keyDescription("Hyper+a"), /Unknown key modifier/);
  assert.throws(() => keyDescription("Bogus"), /Unsupported key/);
});

test("browser interactions and thread/tab isolation", { timeout: 90000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), "agent-web-test-"));
  const http = createServer((request, response) => response.end(fixture));
  const port = await listen(http);
  const reservation = createSocketServer();
  const chromePort = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const env = {
    ...process.env,
    AGENT_WEB_SOCKET: join(temp, "browser.sock"),
    AGENT_WEB_PROFILE_DIR: join(temp, "profile"),
    AGENT_WEB_CHROME_CDP_PORT: String(chromePort),
    AGENT_WEB_IDLE_TIMEOUT_MS: "0",
  };
  delete env.LISTEN_FDS;
  const daemon = spawn(process.execPath, ["daemon/browserd.js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let daemonLog = "";
  daemon.stderr.on("data", data => daemonLog += data);
  const daemonExit = once(daemon, "exit");
  async function cli(thread, ...args) {
    const result = await exec(process.execPath, ["bin/agent-web", ...args], {
      cwd: root, env: { ...env, CODEX_THREAD_ID: thread }, timeout: 25000,
    });
    return result.stdout.trim();
  }
  const a = (...args) => cli("test-a", ...args);
  const b = (...args) => cli("test-b", ...args);
  const url = `http://127.0.0.1:${port}/`;
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try { await a("status"); ready = true; break; }
      catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    assert.ok(ready, daemonLog);
    await a("cdp", "browser", "Browser.getVersion");
    assert.equal(await a("list-tabs"), "No tabs");
    await a("nav", url);
    await a("wait", "#text", "--state", "visible");
    await a("fill", "#text", "controlled");
    assert.equal(await a("eval", "window.controlledValue"), "controlled");
    await a("fill", "#text", "");
    assert.equal(await a("get", "value", "#text"), "");
    await a("fill", "#editable", "new text");
    assert.equal(await a("get", "text", "#editable"), "new text");
    await assert.rejects(a("fill", "#readonly", "bad"), /not an editable/);
    await a("press", "#text", "Enter");
    assert.equal(await a("eval", "window.lastKey"), "Enter");
    await a("press", "#text", "Control+a");
    assert.equal(await a("eval", "window.ctrl"), "true");
    await a("select", "#select", "b");
    assert.equal(await a("get", "value", "#select"), "b");
    await assert.rejects(a("select", "#select", "c"), /No enabled option/);
    await a("check", "#box");
    await a("check", "#box");
    assert.equal(await a("get", "checked", "#box"), "true");
    await a("uncheck", "#box");
    assert.equal(await a("get", "checked", "#box"), "false");
    await assert.rejects(a("check", "#blocked-box"), /did not retain/);
    await a("click", "#far");
    assert.equal(await a("eval", "window.clicked"), "1");
    await a("eval", "setTimeout(() => document.querySelector('#disabled').disabled=false, 350)");
    await a("click", "#disabled");
    await a("eval", "(() => { const c=document.createElement('div'); c.id='cover'; document.body.append(c); setTimeout(() => c.remove(),350); })()");
    await a("click", "#far");
    assert.equal(await a("eval", "window.clicked"), "2");
    await a("eval", "(() => { const c=document.createElement('div'); c.id='cover'; document.body.append(c); })()");
    await assert.rejects(a("click", "#far"), /obscured/);
    assert.equal(await a("eval", "window.clicked"), "2");
    await a("eval", "document.querySelector('#cover').remove()");
    await a("eval", "setTimeout(() => { const e=document.createElement('p'); e.id='later'; e.textContent='Later'; document.body.append(e); },350)");
    await a("wait", "#later", "--state", "visible");
    await a("eval", "setTimeout(() => document.querySelector('#later').remove(),350)");
    await a("wait", "#later", "--state", "hidden");
    await assert.rejects(a("wait", "#missing", "--state", "visible", "--timeout", "100"), /Timed out/);
    await assert.rejects(a("wait", "[", "--state", "hidden"), /valid selector/);
    await a("eval", "setTimeout(() => location.hash='ready?x=1',350)");
    await a("wait-url", `${url}*ready?x=1`);
    await assert.rejects(a("wait-url", `${url}other`, "--timeout", "100"), /Timed out/);
    const first = (await a("list-tabs")).split(/\s+/)[2];
    await a("nav", url, "--new");
    await a("wait", "#text", "--state", "visible");
    const activeBefore = await a("status");
    await b("nav", url);
    const foreign = (await b("list-tabs")).split(/\s+/)[2];
    assert.ok(!(await a("list-tabs")).includes(foreign));
    await assert.rejects(a("eval", "document.title", "--tab", foreign), /not owned/);
    await assert.rejects(a("cdp", "target", foreign, "Runtime.evaluate", '{"expression":"document.title"}'), /not owned/);
    await assert.rejects(a("switch-tab", foreign), /not owned/);
    await assert.rejects(a("nav", url, "--new", "--tab", first), /not supported/);
    await a("snapshot", "--tab", first);
    const ref = await a("find", "role", "textbox", "ref", "--tab", first);
    await a("snapshot");
    await a("fill", ref, "by ref", "--tab", first);
    assert.equal(await a("get", "value", ref, "--tab", first), "by ref");
    await a("fill", "#text", "first tab", "--tab", first);
    assert.equal(await a("get", "value", "#text", "--tab", first), "first tab");
    assert.equal(await a("get", "value", "#text"), "");
    assert.equal(await a("status"), activeBefore);
    // Simultaneous waits must stay bound to their selected tabs.
    await Promise.all([
      a("wait", "#text", "--state", "visible", "--tab", first),
      a("wait", "#text", "--state", "visible"),
    ]);
    await a("nav", `${url}other`, "--tab", first);
    await a("wait-url", `${url}other`, "--tab", first);
    assert.equal(await a("status"), activeBefore);
    await a("close", "--tab", first);
    assert.equal(await a("status"), activeBefore.replace("tabs: 2", "tabs: 1"));
    await a("close-session");
    assert.match(await b("status"), /tabs: 1/);
    await b("close-session");
  } finally {
    daemon.kill("SIGTERM");
    await daemonExit;
    await new Promise(resolve => http.close(resolve));
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
