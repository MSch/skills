/**
 * Virtual CDP Unix-socket multiplexer & shared Target.* session scoping.
 *
 * Holds a single privileged pipe connection to Chrome while giving each
 * agent session its own Unix-socket CDP endpoint (HTTP /json/* + WebSocket
 * /devtools/browser and /devtools/page/<id>) that only sees and controls
 * targets owned by that session, while sharing Chrome's profile/cookies.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";

function targetDescriptor(info) {
  return {
    description: "",
    devtoolsFrontendUrl: "",
    id: info.targetId,
    title: info.title || "",
    type: info.type || "page",
    url: info.url || "",
    webSocketDebuggerUrl: `ws://localhost/devtools/page/${info.targetId}`,
  };
}

function isWsOpen(ws) {
  return ws && ws.readyState === WebSocket.OPEN;
}

function sendJson(ws, obj) {
  if (!isWsOpen(ws)) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch {
    // ignore closed socket race
  }
}

function sendHttpJson(res, status, value) {
  const body = JSON.stringify(value, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function createCdpMux({
  chromeManager,
  sessionStore,
  socketDir,
  onActivityChange = () => {},
  log = () => {},
}) {
  // threadId -> { socketPath, server, clients: Set<VirtualClient> }
  const endpoints = new Map();
  // realSessionId -> { client, threadId, targetId, isPageDirect }
  const sessionOwners = new Map();
  // targetId -> last known TargetInfo (helps synthesize Target.targetCreated)
  const targetInfos = new Map();
  const wss = new WebSocketServer({ noServer: true });

  let boundCdp = null;
  let unbindAny = null;
  let unbindClosed = null;

  function activeClientCount() {
    let count = 0;
    for (const ep of endpoints.values()) count += ep.clients.size;
    return count;
  }

  function emitToDiscoveringClients(threadId, method, params) {
    const ep = endpoints.get(threadId);
    if (!ep) return;
    for (const client of ep.clients) {
      if (client.isPageDirect || !client.discoverTargets) continue;
      if (method === "Target.targetCreated") {
        const id = params.targetInfo?.targetId;
        if (!id || client.knownTargets.has(id)) continue;
        client.knownTargets.add(id);
      } else if (method === "Target.targetDestroyed") {
        const id = params.targetId;
        if (!id || !client.knownTargets.has(id)) continue;
        client.knownTargets.delete(id);
      } else if (method === "Target.targetInfoChanged") {
        const id = params.targetInfo?.targetId;
        if (!id || !client.knownTargets.has(id)) continue;
      }
      sendJson(client.ws, { method, params });
    }
  }

  async function autoAttachTargetForClients(cdp, threadId, info) {
    const ep = endpoints.get(threadId);
    if (!ep || !info?.targetId) return;
    for (const client of [...ep.clients]) {
      if (client.isPageDirect || !client.autoAttach || !isWsOpen(client.ws)) continue;
      if (client.autoAttachedTargets.has(info.targetId)) continue;
      client.autoAttachedTargets.add(info.targetId);
      try {
        const { sessionId } = await cdp.send(
          "Target.attachToTarget",
          { targetId: info.targetId, flatten: client.autoAttachFlatten },
          null,
          10000,
        );
        if (!isWsOpen(client.ws)) {
          cdp.detachFromSession(sessionId).catch(() => {});
          continue;
        }
        client.attachedSessions.set(sessionId, info.targetId);
        sessionOwners.set(sessionId, {
          client,
          threadId,
          targetId: info.targetId,
          isPageDirect: false,
        });
        sendJson(client.ws, {
          method: "Target.attachedToTarget",
          params: {
            sessionId,
            targetInfo: info,
            waitingForDebugger: false,
          },
        });
      } catch (err) {
        client.autoAttachedTargets.delete(info.targetId);
        log("auto-attach failed for", info.targetId, err.message);
      }
    }
  }

  function announceOwnedTarget(cdp, threadId, info) {
    if (!info?.targetId) return;
    targetInfos.set(info.targetId, info);
    emitToDiscoveringClients(threadId, "Target.targetCreated", { targetInfo: info });
    void autoAttachTargetForClients(cdp, threadId, info);
  }

  function onChromeDisconnect() {
    sessionOwners.clear();
    targetInfos.clear();
    for (const ep of endpoints.values()) {
      for (const client of [...ep.clients]) {
        client.ws.close(1011, "Chrome disconnected");
      }
    }
    onActivityChange();
  }

  function bindChrome(cdp) {
    if (boundCdp === cdp) return;
    if (unbindAny) unbindAny();
    if (unbindClosed) unbindClosed();
    boundCdp = cdp;

    unbindAny = cdp.onAny((method, params, eventSessionId) => {
      if (eventSessionId) {
        const entry = sessionOwners.get(eventSessionId);
        if (!entry || !isWsOpen(entry.client.ws)) return;

        // Track sub-targets (OOPIF iframes / workers) auto-attached under an owned session.
        if (method === "Target.attachedToTarget" && params?.sessionId) {
          const childTargetId = params.targetInfo?.targetId || null;
          if (childTargetId) {
            const owner = sessionStore.getGroup(entry.threadId);
            if (!sessionStore.ownsTarget(entry.threadId, childTargetId)) {
              sessionStore.registerTarget(owner, childTargetId, {
                isPage: params.targetInfo?.type === "page",
                activate: false,
              });
            }
            targetInfos.set(childTargetId, params.targetInfo);
          }
          entry.client.attachedSessions.set(params.sessionId, childTargetId);
          sessionOwners.set(params.sessionId, {
            client: entry.client,
            threadId: entry.threadId,
            targetId: childTargetId,
            isPageDirect: false,
          });
        } else if (method === "Target.detachedFromTarget" && params?.sessionId) {
          entry.client.attachedSessions.delete(params.sessionId);
          sessionOwners.delete(params.sessionId);
        }

        const msg = entry.isPageDirect
          ? { method, params }
          : { method, params, sessionId: eventSessionId };
        sendJson(entry.client.ws, msg);
        return;
      }

      // Browser-level target lifecycle events: route strictly to the owning session.
      if (method === "Target.targetCreated" && params?.targetInfo?.targetId) {
        const info = params.targetInfo;
        targetInfos.set(info.targetId, info);
        const ownerId = sessionStore.ownerOfTarget(info.targetId);
        if (ownerId) {
          announceOwnedTarget(cdp, ownerId, info);
        }
        return;
      }

      if (method === "Target.targetInfoChanged" && params?.targetInfo?.targetId) {
        const info = params.targetInfo;
        targetInfos.set(info.targetId, info);
        const ownerId = sessionStore.ownerOfTarget(info.targetId);
        if (ownerId) {
          emitToDiscoveringClients(ownerId, "Target.targetInfoChanged", { targetInfo: info });
        }
        return;
      }

      if (method === "Target.targetDestroyed" && params?.targetId) {
        const targetId = params.targetId;
        targetInfos.delete(targetId);
        // Any client that was told about this target gets the destruction event.
        for (const [threadId, ep] of endpoints.entries()) {
          for (const client of [...ep.clients]) {
            if (client.isPageDirect && client.directTargetId === targetId) {
              client.ws.close(1000, "Target closed");
              continue;
            }
            if (client.knownTargets.has(targetId)) {
              client.knownTargets.delete(targetId);
              sendJson(client.ws, { method: "Target.targetDestroyed", params: { targetId } });
            }
            client.autoAttachedTargets.delete(targetId);
          }
          // Clean up any sessionOwners entries pointing at the destroyed target.
          for (const [sid, entry] of sessionOwners.entries()) {
            if (entry.threadId === threadId && entry.targetId === targetId) {
              entry.client.attachedSessions.delete(sid);
              sessionOwners.delete(sid);
            }
          }
        }
      }
    });

    unbindClosed = cdp.on("CDP.closed", () => {
      if (boundCdp === cdp) {
        boundCdp = null;
        onChromeDisconnect();
      }
    });
  }

  async function ensureBoundChrome() {
    const cdp = await chromeManager.ensure();
    bindChrome(cdp);
    return cdp;
  }

  /**
   * Shared Target.* scoping used by BOTH CLI `rawCdp` and virtual CDP WebSockets.
   * Ensures sessions share cookies/storage while never seeing or modifying foreign tabs.
   */
  async function executeScopedCommand({
    cdp,
    owner,
    method,
    params = {},
    sessionId = null,
    timeout = 30000,
    client = null,
  }) {
    const threadId = owner.id;

    if (method === "Target.getTargets") {
      const result = await cdp.send("Target.getTargets", params, null, timeout);
      return {
        targetInfos: sessionStore.filterTargetInfos(threadId, result.targetInfos),
      };
    }

    if (method === "Target.createTarget") {
      if (params.browserContextId && !owner.browserContexts.has(params.browserContextId)) {
        throw new Error("Browser context is not owned by this session");
      }
      const startupTargets = chromeManager.consumeStartupTargets();
      const result = await cdp.send("Target.createTarget", params, null, timeout);
      sessionStore.registerTarget(owner, result.targetId, { isPage: true, activate: true });
      if (startupTargets.length > 0) {
        await sessionStore.closeStartupTabs(cdp, startupTargets);
      }
      let info = targetInfos.get(result.targetId);
      if (!info) {
        try {
          const fetched = await cdp.send("Target.getTargetInfo", { targetId: result.targetId }, null, 5000);
          info = fetched.targetInfo;
        } catch {
          info = {
            targetId: result.targetId,
            type: "page",
            title: "",
            url: params.url || "about:blank",
            attached: false,
            canAccessOpener: false,
          };
        }
      }
      announceOwnedTarget(cdp, threadId, info);
      return result;
    }

    if (method === "Target.closeTarget") {
      if (!sessionStore.ownsTarget(threadId, params.targetId)) {
        throw new Error("Target is not owned by this session");
      }
      const result = await cdp.send("Target.closeTarget", params, null, timeout);
      sessionStore.removeTarget(owner, params.targetId);
      return result;
    }

    if (method === "Target.activateTarget") {
      if (!sessionStore.ownsTarget(threadId, params.targetId)) {
        throw new Error("Target is not owned by this session");
      }
      const result = await cdp.send("Target.activateTarget", params, null, timeout);
      if (owner.targets.has(params.targetId)) owner.activeTargetId = params.targetId;
      return result;
    }

    if (method === "Target.getTargetInfo") {
      if (params.targetId && !sessionStore.ownsTarget(threadId, params.targetId)) {
        throw new Error("Target is not owned by this session");
      }
      return cdp.send("Target.getTargetInfo", params, sessionId, timeout);
    }

    if (method === "Target.attachToTarget") {
      if (!sessionStore.ownsTarget(threadId, params.targetId)) {
        throw new Error("Target is not owned by this session");
      }
      const result = await cdp.send("Target.attachToTarget", params, sessionId, timeout);
      if (client && result?.sessionId) {
        client.attachedSessions.set(result.sessionId, params.targetId);
        sessionOwners.set(result.sessionId, {
          client,
          threadId,
          targetId: params.targetId,
          isPageDirect: false,
        });
      }
      return result;
    }

    if (method === "Target.detachFromTarget") {
      if (client) {
        if (params.sessionId && !client.attachedSessions.has(params.sessionId)) {
          throw new Error("Session is not owned by this client");
        }
        if (params.targetId && !sessionStore.ownsTarget(threadId, params.targetId)) {
          throw new Error("Target is not owned by this session");
        }
        if (params.sessionId) {
          client.attachedSessions.delete(params.sessionId);
          sessionOwners.delete(params.sessionId);
        }
      } else if (params.targetId && !sessionStore.ownsTarget(threadId, params.targetId)) {
        throw new Error("Target is not owned by this session");
      }
      return cdp.send("Target.detachFromTarget", params, sessionId, timeout);
    }

    if (method === "Target.sendMessageToTarget") {
      if (client) {
        if (params.sessionId && !client.attachedSessions.has(params.sessionId)) {
          throw new Error("Session is not owned by this client");
        }
        if (params.targetId && !sessionStore.ownsTarget(threadId, params.targetId)) {
          throw new Error("Target is not owned by this session");
        }
      } else if (params.targetId && !sessionStore.ownsTarget(threadId, params.targetId)) {
        throw new Error("Target is not owned by this session");
      }
      return cdp.send("Target.sendMessageToTarget", params, sessionId, timeout);
    }

    if (method === "Target.setDiscoverTargets") {
      if (!client) {
        // Keep browserd's global discovery enabled; don't let one-shot CLI calls toggle it off.
        return {};
      }
      const enable = Boolean(params.discover);
      const wasEnabled = client.discoverTargets;
      client.discoverTargets = enable;
      if (enable && !wasEnabled) {
        const { targetInfos: all } = await cdp.send("Target.getTargets", {}, null, 10000);
        for (const info of sessionStore.filterTargetInfos(threadId, all)) {
          targetInfos.set(info.targetId, info);
          if (!client.knownTargets.has(info.targetId)) {
            client.knownTargets.add(info.targetId);
            sendJson(client.ws, { method: "Target.targetCreated", params: { targetInfo: info } });
          }
        }
      }
      return {};
    }

    if (method === "Target.setAutoAttach" && !sessionId) {
      if (!client) {
        throw new Error("Browser-level Target.setAutoAttach requires a persistent CDP connection (use cdp-endpoint)");
      }
      const enable = Boolean(params.autoAttach);
      client.autoAttach = enable;
      client.autoAttachFlatten = params.flatten !== false;
      if (enable) {
        const { targetInfos: all } = await cdp.send("Target.getTargets", {}, null, 10000);
        for (const info of sessionStore.filterTargetInfos(threadId, all)) {
          targetInfos.set(info.targetId, info);
          await autoAttachTargetForClients(cdp, threadId, info);
        }
      }
      return {};
    }

    if (method === "Target.createBrowserContext") {
      const result = await cdp.send("Target.createBrowserContext", params, null, timeout);
      if (result?.browserContextId) owner.browserContexts.add(result.browserContextId);
      return result;
    }

    if (method === "Target.getBrowserContexts") {
      return { browserContextIds: Array.from(owner.browserContexts) };
    }

    if (method === "Target.disposeBrowserContext") {
      if (!owner.browserContexts.has(params.browserContextId)) {
        throw new Error("Browser context is not owned by this session");
      }
      const result = await cdp.send("Target.disposeBrowserContext", params, null, timeout);
      owner.browserContexts.delete(params.browserContextId);
      return result;
    }

    return cdp.send(method, params, sessionId, timeout);
  }

  function attachVirtualClient(ep, threadId, ws, { isPageDirect = false, directTargetId = null, directSessionId = null } = {}) {
    const client = {
      ws,
      threadId,
      isPageDirect,
      directTargetId,
      directSessionId,
      discoverTargets: false,
      autoAttach: false,
      autoAttachFlatten: true,
      knownTargets: new Set(),
      autoAttachedTargets: new Set(),
      attachedSessions: new Map(),
    };

    if (isPageDirect && directSessionId) {
      client.attachedSessions.set(directSessionId, directTargetId);
      sessionOwners.set(directSessionId, {
        client,
        threadId,
        targetId: directTargetId,
        isPageDirect: true,
      });
    }

    ep.clients.add(client);
    sessionStore.beginRequest(threadId);
    onActivityChange();

    ws.on("message", async (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      const { id, method, params = {}, sessionId = null } = msg;
      if (typeof method !== "string") return;

      try {
        const cdp = await ensureBoundChrome();
        const owner = sessionStore.getGroup(threadId);
        let effectiveSessionId = sessionId;

        if (client.isPageDirect) {
          if (sessionId && !client.attachedSessions.has(sessionId)) {
            throw new Error("Session with given id not found.");
          }
          effectiveSessionId = sessionId || client.directSessionId;
        } else if (sessionId && !client.attachedSessions.has(sessionId)) {
          throw new Error("Session with given id not found.");
        }

        const result = await executeScopedCommand({
          cdp,
          owner,
          method,
          params,
          sessionId: effectiveSessionId,
          timeout: 30000,
          client,
        });

        if (id !== undefined) {
          sendJson(ws, {
            id,
            result: result ?? {},
            ...(sessionId && !client.isPageDirect ? { sessionId } : {}),
          });
        }
      } catch (err) {
        if (id !== undefined) {
          sendJson(ws, {
            id,
            error: { code: -32000, message: err.message },
            ...(sessionId && !client.isPageDirect ? { sessionId } : {}),
          });
        }
      }
    });

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      ep.clients.delete(client);
      const cdp = chromeManager.existing();
      for (const sid of client.attachedSessions.keys()) {
        sessionOwners.delete(sid);
        if (cdp?.isOpen()) {
          cdp.detachFromSession(sid).catch(() => {});
        }
      }
      client.attachedSessions.clear();
      sessionStore.endRequest(threadId);
      onActivityChange();
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  async function handleHttpRequest(threadId, req, res) {
    sessionStore.beginRequest(threadId);
    try {
      const parsed = new URL(req.url || "/", "http://localhost");
      const pathname = parsed.pathname;
      const cdp = await ensureBoundChrome();
      const owner = sessionStore.getGroup(threadId);

      if (pathname === "/json/version") {
        const version = await cdp.send("Browser.getVersion", {}, null, 10000);
        sendHttpJson(res, 200, {
          Browser: version.product,
          "Protocol-Version": version.protocolVersion,
          "User-Agent": version.userAgent,
          "V8-Version": version.jsVersion,
          "WebKit-Version": version.revision,
          webSocketDebuggerUrl: "ws://localhost/devtools/browser",
        });
        return;
      }

      if (pathname === "/json" || pathname === "/json/list") {
        const { targetInfos: all } = await cdp.send("Target.getTargets", {}, null, 10000);
        const owned = sessionStore.filterTargetInfos(threadId, all);
        sendHttpJson(res, 200, owned.map(targetDescriptor));
        return;
      }

      if (pathname === "/json/new") {
        const url = parsed.search ? decodeURIComponent(parsed.search.slice(1)) : "about:blank";
        const { targetId } = await executeScopedCommand({
          cdp,
          owner,
          method: "Target.createTarget",
          params: { url },
        });
        const info = targetInfos.get(targetId) || { targetId, type: "page", title: "", url };
        sendHttpJson(res, 200, targetDescriptor(info));
        return;
      }

      if (pathname.startsWith("/json/close/")) {
        const targetId = decodeURIComponent(pathname.slice("/json/close/".length));
        if (!sessionStore.ownsTarget(threadId, targetId)) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("No such target id");
          return;
        }
        await executeScopedCommand({
          cdp,
          owner,
          method: "Target.closeTarget",
          params: { targetId },
        });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("Target is closing");
        return;
      }

      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(err.message);
    } finally {
      sessionStore.endRequest(threadId);
    }
  }

  async function handleUpgrade(ep, threadId, req, socket, head) {
    try {
      const parsed = new URL(req.url || "/", "http://localhost");
      const pathname = parsed.pathname;

      if (pathname === "/devtools/browser" || pathname.startsWith("/devtools/browser/")) {
        await ensureBoundChrome();
        sessionStore.getGroup(threadId);
        wss.handleUpgrade(req, socket, head, (ws) => {
          attachVirtualClient(ep, threadId, ws, { isPageDirect: false });
        });
        return;
      }

      if (pathname.startsWith("/devtools/page/")) {
        const targetId = decodeURIComponent(pathname.slice("/devtools/page/".length));
        if (!sessionStore.ownsTarget(threadId, targetId)) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\nTarget is not owned by this session");
          return;
        }
        const cdp = await ensureBoundChrome();
        const { sessionId } = await cdp.send(
          "Target.attachToTarget",
          { targetId, flatten: true },
          null,
          10000,
        );
        wss.handleUpgrade(req, socket, head, (ws) => {
          attachVirtualClient(ep, threadId, ws, {
            isPageDirect: true,
            directTargetId: targetId,
            directSessionId: sessionId,
          });
        });
        return;
      }

      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\nNot found");
    } catch (err) {
      socket.end(`HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n${err.message}`);
    }
  }

  function socketPathForSession(threadId) {
    const hash = createHash("sha256").update(threadId).digest("hex").slice(0, 16);
    return join(socketDir, `cdp-${hash}.sock`);
  }

  async function ensureEndpoint(threadId) {
    if (endpoints.has(threadId)) {
      const ep = endpoints.get(threadId);
      return {
        socketPath: ep.socketPath,
        browserWsUrl: "ws://localhost/devtools/browser",
      };
    }

    if (!existsSync(socketDir)) mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    const socketPath = socketPathForSession(threadId);
    rmSync(socketPath, { force: true });

    const ep = { socketPath, server: null, clients: new Set() };
    const server = http.createServer((req, res) => {
      void handleHttpRequest(threadId, req, res);
    });
    server.on("upgrade", (req, socket, head) => {
      void handleUpgrade(ep, threadId, req, socket, head);
    });
    ep.server = server;

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // ignore on platforms where chmod on sockets fails
    }

    endpoints.set(threadId, ep);
    sessionStore.getGroup(threadId);
    log("started virtual CDP socket for", threadId, "at", socketPath);
    return {
      socketPath,
      browserWsUrl: "ws://localhost/devtools/browser",
    };
  }

  function closeEndpoint(threadId) {
    const ep = endpoints.get(threadId);
    if (!ep) return false;
    endpoints.delete(threadId);
    for (const client of [...ep.clients]) {
      client.ws.close(1000, "Session closed");
    }
    ep.clients.clear();
    try {
      ep.server.close();
    } catch {
      // ignore
    }
    rmSync(ep.socketPath, { force: true });
    onActivityChange();
    return true;
  }

  function closeAll() {
    for (const threadId of [...endpoints.keys()]) {
      closeEndpoint(threadId);
    }
  }

  async function announceTargetId(cdp, threadId, targetId) {
    let info = targetInfos.get(targetId);
    if (!info) {
      try {
        const fetched = await cdp.send("Target.getTargetInfo", { targetId }, null, 5000);
        info = fetched.targetInfo;
      } catch {
        return;
      }
    }
    if (info) announceOwnedTarget(cdp, threadId, info);
  }

  return {
    bindChrome,
    announceTargetId,
    executeScopedCommand,
    ensureEndpoint,
    closeEndpoint,
    closeAll,
    activeClientCount,
    getEndpointPath: (threadId) => endpoints.get(threadId)?.socketPath || null,
  };
}
