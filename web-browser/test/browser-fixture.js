import assert from "node:assert/strict";
import { spawn, spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { callDaemon, isDaemonRunning } from "../lib/daemon-rpc.js";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
let nativeEnsured = false;

function ensureNative() {
  if (nativeEnsured) return;
  const result = spawnSync(process.execPath, ["scripts/ensure-native.js"], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "scripts/ensure-native.js failed");
  nativeEnsured = true;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

export async function withBrowser(fixture, run, { extraEnv = {} } = {}) {
  ensureNative();
  const temp = await mkdtemp(join(tmpdir(), "agent-web-test-"));
  const codexHome = join(temp, "codex-home");
  const codexAppToolsDir = join(temp, "codex-app-tools");
  const http = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(typeof fixture === "function" ? fixture(request) : fixture);
  });
  const port = await listen(http);
  const env = {
    ...process.env,
    XDG_STATE_HOME: join(temp, "state"),
    AGENT_WEB_SOCKET: join(temp, "browser.sock"),
    AGENT_WEB_PROFILE_DIR: join(temp, "profile"),
    AGENT_WEB_IDLE_TIMEOUT_MS: "0",
    ...extraEnv,
  };
  delete env.LISTEN_FDS;
  delete env.AGENT_WEB_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_HOME;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.ANTIGRAVITY_LS_ADDRESS;
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  delete env.TMUX;
  delete env.TMUX_PANE;

  const daemon = spawn(process.execPath, ["daemon/browserd.js"], {
    cwd: root,
    env: { ...env, CODEX_HOME: codexHome, AGENT_WEB_CODEX_APP_TOOLS_DIR: codexAppToolsDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let daemonLog = "";
  daemon.stderr.on("data", (data) => (daemonLog += data));
  const daemonExit = once(daemon, "exit");

  async function cli(session, ...args) {
    const result = await exec(process.execPath, ["bin/agent-web", ...args], {
      cwd: root,
      env: { ...env, AGENT_WEB_SESSION_ID: session },
      timeout: 25000,
    });
    return result.stdout.trim();
  }

  async function cliWithEnv(customEnv, ...args) {
    const result = await exec(process.execPath, ["bin/agent-web", ...args], {
      cwd: root,
      env: { ...env, ...customEnv },
      timeout: 25000,
    });
    return result.stdout.trim();
  }

  const a = (...args) => cli("test-a", ...args);
  const b = (...args) => cli("test-b", ...args);
  const url = `http://127.0.0.1:${port}/`;
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try {
        if (isDaemonRunning(env.AGENT_WEB_SOCKET)) {
          await callDaemon("status", {}, { socketPath: env.AGENT_WEB_SOCKET, sessionId: "test-a" });
          ready = true;
          break;
        }
      } catch {
        // retry until daemon finishes binding
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(ready, daemonLog);
    await run({
      a,
      b,
      cli,
      cliWithEnv,
      url,
      temp,
      codexHome,
      codexAppToolsDir,
      socketPath: env.AGENT_WEB_SOCKET,
      daemon,
      daemonExit,
    });
  } finally {
    daemon.kill("SIGTERM");
    await daemonExit;
    await new Promise((resolve) => http.close(resolve));
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
