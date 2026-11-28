import net from "node:net";
import { join } from "node:path";

export function defaultSocketPath() {
  if (process.env.AGENT_WEB_SOCKET) return process.env.AGENT_WEB_SOCKET;
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    throw new Error("XDG_RUNTIME_DIR is not set; cannot locate agent-web socket");
  }
  return join(runtimeDir, "agent-web", "browser.sock");
}

const SESSION_ENV_VARS = [
  "AGENT_WEB_SESSION_ID",
  "CODEX_THREAD_ID",
  "CLAUDE_CODE_SESSION_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
];

export function resolveSessionId(env = process.env) {
  for (const name of SESSION_ENV_VARS) {
    const value = env[name]?.trim();
    if (value) return value;
  }

  const tmuxPane = env.TMUX_PANE?.trim();
  if (tmuxPane) {
    const tmuxParts = (env.TMUX || "").trim().split(",");
    const serverPid = tmuxParts.length >= 3 ? tmuxParts[tmuxParts.length - 2].trim() : "";
    if (!/^\d+$/.test(serverPid)) {
      throw new Error("TMUX_PANE is set without a valid TMUX environment variable");
    }
    return `tmux:${serverPid}:${tmuxPane}`;
  }

  throw new Error(
    "No browser session ID found; set AGENT_WEB_SESSION_ID (or run inside Codex, Claude Code, Antigravity, or tmux)",
  );
}

export function callDaemon(method, params = {}, options = {}) {
  const sessionId = options.sessionId || resolveSessionId();
  const socketPath = options.socketPath || defaultSocketPath();
  const timeout = options.timeout ?? 45000;
  const request = {
    id: 1,
    method,
    params,
    sessionId,
  };

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const chunks = [];
    const timeoutId = setTimeout(() => {
      socket.destroy();
      reject(new Error(`daemon RPC timeout: ${method}`));
    }, timeout);

    socket.on("connect", () => {
      socket.end(`${JSON.stringify(request)}\n`);
    });

    socket.on("data", (chunk) => {
      chunks.push(chunk);
    });

    socket.on("end", () => {
      clearTimeout(timeoutId);
      let response;
      try {
        response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch (e) {
        reject(new Error(`invalid daemon response: ${e.message}`));
        return;
      }

      if (!response.ok) {
        reject(new Error(response.error || `daemon RPC failed: ${method}`));
        return;
      }
      resolve(response.result);
    });

    socket.on("error", (e) => {
      clearTimeout(timeoutId);
      if (e.code === "ENOENT" || e.code === "ECONNREFUSED") {
        reject(
          new Error(
            `agent-web browser daemon is not available at ${socketPath}; enable and start systemd/agent-web-browser.socket`,
          ),
        );
        return;
      }
      reject(e);
    });
  });
}
