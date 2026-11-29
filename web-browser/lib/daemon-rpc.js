import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { readProcStat } from "./pidfd-watch.js";

const TMUX_SCOPE_RE = /\/tmux-spawn-([0-9a-f-]+)\.scope$/i;

export function defaultSocketPath(env = process.env) {
  if (env.AGENT_WEB_SOCKET) return env.AGENT_WEB_SOCKET;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    throw new Error("XDG_RUNTIME_DIR is not set; cannot locate agent-web socket");
  }
  return join(runtimeDir, "agent-web", "browser.sock");
}

export function daemonPidPath(socketPath = defaultSocketPath()) {
  return `${socketPath}.pid`;
}

export function isDaemonRunning(socketPath = defaultSocketPath()) {
  let text;
  try {
    text = readFileSync(daemonPidPath(socketPath), "utf8").trim();
  } catch {
    return false;
  }
  if (!/^\d+$/.test(text)) return false;
  const pid = Number(text);
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function readUnifiedCgroup(pid) {
  let text;
  try {
    text = readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return null;
  }
  for (const line of text.trim().split("\n")) {
    const firstColon = line.indexOf(":");
    const secondColon = line.indexOf(":", firstColon + 1);
    if (firstColon === -1 || secondColon === -1) continue;
    const hierarchy = line.slice(0, firstColon);
    const controllers = line.slice(firstColon + 1, secondColon);
    const path = line.slice(secondColon + 1).trim();
    if (hierarchy === "0" && controllers === "") return path || null;
  }
  return null;
}

const DEFAULT_PROC = {
  get selfPid() {
    return process.pid;
  },
  readCgroup: readUnifiedCgroup,
  readStat: readProcStat,
  pathExists: existsSync,
};

export function codexControlSocketPath(env = process.env) {
  const codexHome = env.CODEX_HOME?.trim() || join(env.HOME || homedir(), ".codex");
  return join(codexHome, "app-server-control", "app-server-control.sock");
}

export function resolveSessionContext(env = process.env, proc = DEFAULT_PROC) {
  const explicitSessionId = env.AGENT_WEB_SESSION_ID?.trim();
  if (explicitSessionId) return { sessionId: explicitSessionId, owner: null };

  const codexThreadId = env.CODEX_THREAD_ID?.trim();
  if (codexThreadId) {
    const controlSocketPath = codexControlSocketPath(env);
    const pathExists = proc.pathExists ?? existsSync;
    if (!pathExists(controlSocketPath)) {
      throw new Error(
        `Codex app-server control socket not found at ${controlSocketPath}; ensure Codex app-server daemon is running`,
      );
    }
    return {
      sessionId: `codex:${codexThreadId}`,
      owner: {
        type: "codex",
        threadId: codexThreadId,
        controlSocketPath,
      },
    };
  }

  const claudeSessionId = env.CLAUDE_CODE_SESSION_ID?.trim();
  if (claudeSessionId) return { sessionId: `claude:${claudeSessionId}`, owner: null };

  const antigravityConversationId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  if (antigravityConversationId) {
    const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!lsAddress || !csrfToken) {
      throw new Error(
        "ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are required when ANTIGRAVITY_CONVERSATION_ID is set",
      );
    }
    return {
      sessionId: `antigravity:${antigravityConversationId}`,
      owner: {
        type: "antigravity",
        conversationId: antigravityConversationId,
        lsAddress,
        csrfToken,
      },
    };
  }

  const rawTmux = env.TMUX?.trim() || "";
  const rawTmuxPane = env.TMUX_PANE?.trim() || "";
  if (rawTmux || rawTmuxPane) {
    const tmuxParts = rawTmux.split(",");
    const serverPidStr = tmuxParts.length >= 3 ? tmuxParts[tmuxParts.length - 2].trim() : "";
    if (!rawTmux || !/^\d+$/.test(serverPidStr)) {
      throw new Error(
        "TMUX environment variable is missing or invalid; both TMUX and TMUX_PANE are required in tmux",
      );
    }
    if (!rawTmuxPane) {
      throw new Error("TMUX_PANE is required when running inside tmux");
    }

    const scopePath = proc.readCgroup(proc.selfPid);
    const scopeMatch = scopePath && TMUX_SCOPE_RE.exec(scopePath);
    if (!scopeMatch) {
      throw new Error(
        `Expected tmux pane systemd scope (tmux-spawn-<uuid>.scope) in /proc/self/cgroup (got ${scopePath ?? "none"}); ensure tmux is built with systemd cgroup support`,
      );
    }

    const serverPid = Number(serverPidStr);
    const visited = new Set();
    let pid = proc.selfPid;
    let paneRoot = null;

    while (Number.isInteger(pid) && pid > 1 && !visited.has(pid)) {
      visited.add(pid);
      if (proc.readCgroup(pid) !== scopePath) break;
      const stat = proc.readStat(pid);
      if (!stat) break;
      if (stat.ppid === serverPid) {
        paneRoot = { type: "pid", pid: stat.pid, startTime: stat.startTime };
        break;
      }
      pid = stat.ppid;
    }

    if (!paneRoot) {
      throw new Error(
        `Could not locate tmux pane root process (ppid=${serverPid}) inside ${scopePath}`,
      );
    }

    return {
      sessionId: `tmux:${scopeMatch[1]}`,
      owner: paneRoot,
    };
  }

  throw new Error(
    "No browser session ID found; set AGENT_WEB_SESSION_ID (or run inside Codex, Claude Code, Antigravity, or tmux)",
  );
}

export function resolveSessionId(env = process.env, proc = DEFAULT_PROC) {
  return resolveSessionContext(env, proc).sessionId;
}

export function callDaemon(method, params = {}, options = {}) {
  const context = options.sessionId
    ? { sessionId: options.sessionId, owner: options.owner ?? null }
    : resolveSessionContext();
  const socketPath = options.socketPath || defaultSocketPath();
  const timeout = options.timeout ?? 45000;
  const request = {
    id: 1,
    method,
    params,
    sessionId: context.sessionId,
    ...(context.owner ? { owner: context.owner } : {}),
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
