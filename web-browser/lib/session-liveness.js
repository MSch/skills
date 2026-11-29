/**
 * Pluggable owner liveness probes for shared-host coding agents.
 *
 * Each registered owner type implements:
 *   validate(owner) -> void (throws on invalid descriptor)
 *   probe(owner)    -> Promise<{
 *     alive: boolean,
 *     running?: boolean,
 *     lastActivityAt?: number,
 *     reason?: string,
 *   }>
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { CODEX_APP_TOOLS_DIR, codexDesktopSocketPaths, queryCodexDesktopThread } from "./codex-desktop.js";

const PROBE_TIMEOUT_MS = 5000;
const CODEX_CONTROL_SOCKET_PATH = resolve(
  process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
  "app-server-control",
  "app-server-control.sock",
);

const UNREACHABLE_CODES = new Set([
  "ENOENT",
  "ENOTSOCK",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EPIPE",
]);

function validateAntigravityOwner(owner) {
  if (typeof owner.conversationId !== "string" || !owner.conversationId.trim()) {
    throw new Error("antigravity owner requires conversationId");
  }
  if (typeof owner.lsAddress !== "string" || !owner.lsAddress.trim()) {
    throw new Error("antigravity owner requires lsAddress");
  }
  if (typeof owner.csrfToken !== "string" || !owner.csrfToken.trim()) {
    throw new Error("antigravity owner requires csrfToken");
  }
}

async function probeAntigravityOwner(owner) {
  let response;
  try {
    response = await fetch(
      `http://${owner.lsAddress}/product.v1.ConversationService/GetConversation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": owner.csrfToken,
        },
        body: JSON.stringify({ conversationId: owner.conversationId }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      },
    );
  } catch (err) {
    const code = err?.cause?.code || err?.code;
    if (code && UNREACHABLE_CODES.has(code)) {
      return { alive: false, reason: `Antigravity server unreachable (${code})` };
    }
    throw err;
  }

  if (response.status === 404) {
    return { alive: false, reason: "Antigravity conversation deleted" };
  }
  if (response.status === 401 || response.status === 403) {
    return { alive: false, reason: `Antigravity server rejected credentials (HTTP ${response.status})` };
  }
  if (!response.ok) {
    throw new Error(`Antigravity GetConversation failed with HTTP ${response.status}`);
  }

  const data = await response.json();
  if (data?.annotations?.archived === true) {
    return { alive: false, reason: "Antigravity conversation archived" };
  }

  const runState = data?.state?.runState;
  const running = runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING";
  const parsedUpdate = Date.parse(data?.state?.updateTime || "");
  const lastActivityAt = Number.isFinite(parsedUpdate) ? parsedUpdate : undefined;

  return {
    alive: true,
    running,
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  };
}

function validateCodexOwner(owner) {
  if (typeof owner.threadId !== "string" || !owner.threadId.trim()) {
    throw new Error("codex owner requires threadId");
  }
}

export function assertCodexOwnerEndpoint() {
  if (!existsSync(CODEX_CONTROL_SOCKET_PATH) && codexDesktopSocketPaths().length === 0) {
    throw new Error(
      `Codex app-server control socket not found at ${CODEX_CONTROL_SOCKET_PATH} and no Codex Desktop sockets found in ${CODEX_APP_TOOLS_DIR}`,
    );
  }
}

function queryCodexThread(socketPath, threadId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${socketPath}:/`);
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      fn(value);
    };

    const timer = setTimeout(() => {
      finish(reject, new Error(`Codex thread/read timed out after ${PROBE_TIMEOUT_MS}ms`));
    }, PROBE_TIMEOUT_MS);
    timer.unref();

    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "agent-web-browserd", version: "1.0" },
          },
        }),
      );
    });

    ws.on("message", (buf) => {
      let msg;
      try {
        msg = JSON.parse(buf.toString("utf8"));
      } catch (err) {
        finish(reject, new Error(`Invalid JSON from Codex app-server: ${err.message}`));
        return;
      }

      if (msg.id === 1) {
        if (msg.error) {
          finish(reject, new Error(`Codex initialize failed: ${msg.error.message || msg.error.code}`));
          return;
        }
        ws.send(JSON.stringify({ method: "initialized" }));
        ws.send(
          JSON.stringify({
            id: 2,
            method: "thread/read",
            params: { threadId, includeTurns: false },
          }),
        );
        return;
      }

      if (msg.id === 2) {
        finish(resolve, msg);
      }
    });

    ws.on("error", (err) => {
      finish(reject, err);
    });

    ws.on("close", () => {
      finish(reject, new Error("Codex app-server closed connection before thread/read response"));
    });
  });
}

async function readLocalCodexThread(threadId) {
  let msg;
  try {
    msg = await queryCodexThread(CODEX_CONTROL_SOCKET_PATH, threadId);
  } catch (err) {
    const code = err?.cause?.code || err?.code;
    if (code && UNREACHABLE_CODES.has(code)) {
      return { reason: `Codex app-server unreachable (${code})` };
    }
    throw err;
  }

  if (msg.error) {
    if (msg.error.code === -32600) {
      return { reason: msg.error.message || "Codex thread not found" };
    }
    throw new Error(`Codex thread/read failed: ${msg.error.message || msg.error.code}`);
  }

  const thread = msg.result?.thread;
  if (thread?.id !== threadId || typeof thread.status?.type !== "string") {
    throw new Error(`Codex thread/read returned invalid status for ${threadId}`);
  }
  return { thread };
}

function codexThreadLiveness(thread) {
  const statusType = thread.status.type;
  if (statusType === "notLoaded") {
    return { alive: false, reason: "Codex thread not loaded" };
  }

  const running = statusType === "active";
  const updatedAtSec = thread.updatedAt;
  const lastActivityAt =
    typeof updatedAtSec === "number" && Number.isFinite(updatedAtSec)
      ? updatedAtSec * 1000
      : undefined;

  return {
    alive: true,
    running,
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  };
}

async function probeCodexOwner({ threadId }) {
  const local = await readLocalCodexThread(threadId);
  if (local.thread) return codexThreadLiveness(local.thread);

  let desktopError;
  for (const socketPath of codexDesktopSocketPaths()) {
    try {
      const thread = await queryCodexDesktopThread(socketPath, threadId, PROBE_TIMEOUT_MS);
      if (thread) return codexThreadLiveness(thread);
    } catch (err) {
      if (!UNREACHABLE_CODES.has(err.code)) desktopError ??= err;
    }
  }
  if (desktopError) throw desktopError;
  return { alive: false, reason: local.reason };
}

const PROBE_PROVIDERS = new Map([
  [
    "antigravity",
    {
      validate: validateAntigravityOwner,
      probe: probeAntigravityOwner,
    },
  ],
  [
    "codex",
    {
      validate: validateCodexOwner,
      probe: probeCodexOwner,
    },
  ],
]);

export function hasLivenessProbe(type) {
  return PROBE_PROVIDERS.has(type);
}

export function validateProbeOwner(owner) {
  if (!owner || typeof owner !== "object" || typeof owner.type !== "string") {
    throw new Error("owner must be an object with a string type");
  }
  const provider = PROBE_PROVIDERS.get(owner.type);
  if (!provider) {
    throw new Error(`Unsupported liveness probe owner type: ${owner.type}`);
  }
  provider.validate(owner);
}

export async function probeOwnerLiveness(owner) {
  const provider = PROBE_PROVIDERS.get(owner?.type);
  if (!provider) {
    throw new Error(`Unsupported liveness probe owner type: ${owner?.type}`);
  }
  return provider.probe(owner);
}
