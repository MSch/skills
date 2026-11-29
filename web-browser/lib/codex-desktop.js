import { lstatSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

const UID = process.getuid();
export const CODEX_APP_TOOLS_DIR =
  process.env.AGENT_WEB_CODEX_APP_TOOLS_DIR || `/tmp/codex-app-tools-${UID}`;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
let nextCallId = 0;

export function codexDesktopSocketPaths() {
  const dir = lstatSync(CODEX_APP_TOOLS_DIR, { throwIfNoEntry: false });
  if (!dir) return [];
  if (!dir.isDirectory() || dir.uid !== UID || (dir.mode & 0o077) !== 0) {
    throw new Error(`Expected a private, user-owned Codex Desktop socket directory at ${CODEX_APP_TOOLS_DIR}`);
  }
  return readdirSync(CODEX_APP_TOOLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isSocket() && entry.name.endsWith(".sock"))
    .map((entry) => join(CODEX_APP_TOOLS_DIR, entry.name))
    .sort();
}

// Hack for Dot computer use. Hosted Dot threads are visible through the desktop's
// private app-tools pipe even when the regular Codex app server has no record of them.
export async function queryCodexDesktopThread(socketPath, threadId, timeoutMs) {
  const callId = `agent-web-${process.pid}-${++nextCallId}`;
  const request = Buffer.from(JSON.stringify({
    id: 1,
    jsonrpc: "2.0",
    method: "tools/call",
    params: {
      callerSource: "codex",
      hostId: "durable",
      threadId,
      turnId: `mcp-turn-${callId}`,
      callId,
      namespace: "codex_app",
      tool: "read_thread",
      arguments: { threadId, hostId: "durable", includeTurns: false, includeOutputs: false },
    },
  }));
  // The desktop's native app-tools pipe uses a four-byte little-endian length prefix.
  const header = Buffer.alloc(4);
  header.writeUInt32LE(request.length);

  const reply = await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy(new Error(`Codex Desktop read_thread timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    let response = Buffer.alloc(0);
    socket.once("connect", () => socket.write(Buffer.concat([header, request])));
    socket.on("data", (chunk) => {
      response = Buffer.concat([response, chunk]);
      if (response.length < 4) return;
      const size = response.readUInt32LE(0);
      if (size > MAX_FRAME_BYTES || response.length > size + 4) {
        socket.destroy(new Error("Invalid Codex Desktop app-tools frame size"));
        return;
      }
      if (response.length < size + 4) return;
      try {
        resolve(JSON.parse(response.toString("utf8", 4)));
        socket.destroy();
      } catch (err) {
        socket.destroy(err);
      }
    });
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("Codex Desktop closed the connection before replying to read_thread"));
    });
  });

  if (reply?.jsonrpc !== "2.0" || reply.id !== 1) {
    throw new Error("Invalid Codex Desktop app-tools response");
  }
  if (reply.error) {
    throw new Error(`Codex Desktop read_thread failed: ${reply.error.message || reply.error.code}`);
  }
  const content = reply.result?.contentItems?.find((item) => item.type === "inputText")?.text;
  if (typeof content !== "string" || typeof reply.result.success !== "boolean") {
    throw new Error("Codex Desktop read_thread returned an invalid tool result");
  }
  if (!reply.result.success) {
    if (content.startsWith(`No Codex thread found for threadId: ${threadId}.`)) return null;
    throw new Error(`Codex Desktop read_thread failed: ${content}`);
  }
  const { thread } = JSON.parse(content);
  if (thread?.id !== threadId || typeof thread.status?.type !== "string") {
    throw new Error(`Codex Desktop read_thread returned invalid status for ${threadId}`);
  }
  return thread;
}
