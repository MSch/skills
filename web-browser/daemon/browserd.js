#!/usr/bin/env node

import net from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createChromeManager } from "../lib/chrome-launcher.js";
import { createCdpMux } from "../lib/cdp-mux.js";
import { daemonPidPath, defaultSocketPath } from "../lib/daemon-rpc.js";
import { loadPidfdAddon, watchPidExit } from "../lib/pidfd-watch.js";
import { createSessionStore } from "../lib/session-store.js";
import { createRpcHandler } from "../lib/rpc-handlers.js";

const DEBUG = process.env.DEBUG === "1";
const log = DEBUG ? (...args) => console.error("[browserd]", ...args) : () => {};

loadPidfdAddon();

const IDLE_TIMEOUT_MS = Number(process.env.AGENT_WEB_IDLE_TIMEOUT_MS ?? 600000);
const HEADLESS = process.env.AGENT_WEB_HEADLESS === "1";
const HOME = process.env.HOME || homedir();
const CACHE_ROOT = join(HOME, ".cache", "agent-web");
const PROFILE_DIR = process.env.AGENT_WEB_PROFILE_DIR || join(CACHE_ROOT, "profile");
const SOCKET_PATH = process.env.AGENT_WEB_SOCKET || defaultSocketPath();
const SOCKET_DIR = dirname(SOCKET_PATH);
const PID_PATH = daemonPidPath(SOCKET_PATH);
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const SOCKET_READ_TIMEOUT_MS = 30000;

let idleTimer = null;
let inFlightRequests = 0;
let shuttingDown = false;

const sessionStore = createSessionStore({
  idleTimeoutMs: IDLE_TIMEOUT_MS,
  onSessionIdle: async (sessionId) => {
    if (shuttingDown) return;
    if (sessionStore.inFlightCount(sessionId) > 0) return;
    cdpMux.closeEndpoint(sessionId);
    const cdp = chromeManager.existing();
    const closed = await sessionStore.closeGroupTargets(
      cdp,
      sessionId,
      `idle for ${IDLE_TIMEOUT_MS}ms`,
    );
    log(`session ${sessionId} idle for ${IDLE_TIMEOUT_MS}ms; closed ${closed} target(s)`);
    if (
      sessionStore.listClients().length === 0 &&
      inFlightRequests === 0 &&
      cdpMux.activeClientCount() === 0
    ) {
      log("no active sessions remaining; exiting");
      shutdown();
    }
  },
  watchPid: watchPidExit,
  onOwnerPidExit: async (pid, sessionIds, err) => {
    if (shuttingDown) return;
    if (err) {
      log(`pidfd watcher error for pid ${pid}:`, err.message);
      return;
    }
    const cdp = chromeManager.existing();
    for (const sessionId of sessionIds) {
      cdpMux.closeEndpoint(sessionId);
      const closed = await sessionStore.closeGroupTargets(
        cdp,
        sessionId,
        `owner pid ${pid} exited`,
      );
      log(`owner pid ${pid} exited; closed ${closed} target(s) for ${sessionId}`);
    }
    if (
      sessionStore.listClients().length === 0 &&
      inFlightRequests === 0 &&
      cdpMux.activeClientCount() === 0
    ) {
      log("no active sessions remaining; exiting");
      shutdown();
    }
  },
  log,
});
const chromeManager = createChromeManager({
  profileDir: PROFILE_DIR,
  headless: HEADLESS,
  onDisconnect: () => {
    sessionStore.clear();
    armIdleTimer();
  },
  onTargetCreated: (params) => sessionStore.onTargetCreated(params),
  onTargetDestroyed: (params) => sessionStore.onTargetDestroyed(params),
  log,
});
const cdpMux = createCdpMux({
  chromeManager,
  sessionStore,
  socketDir: SOCKET_DIR,
  onActivityChange: armIdleTimer,
  log,
});
const handleRequest = createRpcHandler({ chromeManager, sessionStore, cdpMux, log });

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function armIdleTimer() {
  clearIdleTimer();
  if (shuttingDown || inFlightRequests > 0 || cdpMux.activeClientCount() > 0) return;
  if (sessionStore.listClients().length > 0) return;
  if (!Number.isFinite(IDLE_TIMEOUT_MS) || IDLE_TIMEOUT_MS <= 0) return;
  idleTimer = setTimeout(() => {
    log(`no active sessions for ${IDLE_TIMEOUT_MS}ms; exiting`);
    shutdown();
  }, IDLE_TIMEOUT_MS);
  idleTimer.unref();
}

function writePidFile() {
  ensureDir(dirname(PID_PATH));
  writeFileSync(PID_PATH, `${process.pid}\n`, { mode: 0o600 });
}

function removePidFile() {
  try {
    const current = readFileSync(PID_PATH, "utf8").trim();
    if (current === String(process.pid)) {
      rmSync(PID_PATH, { force: true });
    }
  } catch {
    // ignore
  }
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearIdleTimer();
  removePidFile();
  cdpMux.closeAll();
  sessionStore.clear();
  chromeManager.kill();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

function handleSocket(socket) {
  const chunks = [];
  let totalBytes = 0;
  let aborted = false;

  const readTimer = setTimeout(() => {
    if (aborted) return;
    aborted = true;
    if (!socket.writableEnded) {
      socket.end(`${JSON.stringify({ id: null, ok: false, error: "RPC request read timeout" })}\n`);
    }
    socket.destroy();
  }, SOCKET_READ_TIMEOUT_MS);

  socket.on("error", (e) => {
    clearTimeout(readTimer);
    log("socket error", e.message);
  });

  socket.on("data", (chunk) => {
    if (aborted) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_REQUEST_BYTES) {
      aborted = true;
      clearTimeout(readTimer);
      if (!socket.writableEnded) {
        socket.end(`${JSON.stringify({ id: null, ok: false, error: "RPC request exceeds maximum size" })}\n`);
      }
      socket.destroy();
      return;
    }
    chunks.push(chunk);
  });

  socket.on("end", async () => {
    clearTimeout(readTimer);
    if (aborted) return;

    let request;
    let requestSessionId = null;
    inFlightRequests++;
    clearIdleTimer();
    try {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      request = JSON.parse(text);
      if (typeof request?.sessionId === "string" && request.sessionId.trim()) {
        requestSessionId = request.sessionId.trim();
        sessionStore.beginRequest(requestSessionId);
      }
      const result = await handleRequest(request);
      if (!socket.writableEnded) {
        socket.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      }
    } catch (e) {
      if (!socket.writableEnded) {
        socket.end(
          `${JSON.stringify({ id: request?.id ?? null, ok: false, error: e.message })}\n`,
        );
      }
    } finally {
      if (requestSessionId) sessionStore.endRequest(requestSessionId);
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      armIdleTimer();
    }
  });
}

const server = net.createServer({ allowHalfOpen: true }, handleSocket);

if (process.env.LISTEN_FDS === "1") {
  server.listen({ fd: 3 }, () => {
    writePidFile();
    log("listening on systemd fd 3");
    armIdleTimer();
  });
} else {
  const socketPath = process.env.AGENT_WEB_SOCKET;
  if (!socketPath) throw new Error("AGENT_WEB_SOCKET is required outside socket activation");
  ensureDir(dirname(socketPath));
  rmSync(socketPath, { force: true });
  server.listen(socketPath, () => {
    writePidFile();
    log("listening on", socketPath);
    armIdleTimer();
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
