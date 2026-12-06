import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import {
  checkElement,
  clickElement,
  elementCall,
  elementVisible,
  fillElement,
  hoverElement,
  isMissingElement,
  poll,
  pressElement,
  releaseObject,
  scrollPage,
  selectElement,
  typeElement,
  uploadFiles,
} from "./interactions.js";
import {
  collectFrames,
  COOKIE_DISMISS_SCRIPT,
  IFRAME_DISMISS_SCRIPT,
  PICK_SCRIPT,
} from "./page-scripts.js";
import { assertCodexOwnerEndpoint } from "./session-liveness.js";
import {
  buildSnapshot,
  buildSnapshotWithStructure,
  ensureRefsCurrent,
  findRef,
  refInfo,
} from "./snapshot.js";

const TAB_METHODS = new Set([
  "nav",
  "snapshot",
  "read",
  "click",
  "hover",
  "fill",
  "type",
  "scroll",
  "upload",
  "dialog",
  "get",
  "find",
  "eval",
  "rawCdp",
  "screenshot",
  "pick",
  "dismissCookies",
  "close",
  "press",
  "select",
  "check",
  "uncheck",
  "wait",
  "waitUrl",
]);

const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right", "top", "bottom"]);

function waitTimeout(value) {
  const timeout = value ?? 10000;
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > 300000) {
    throw new Error("Timeout must be an integer between 0 and 300000ms");
  }
  return timeout;
}

async function waitForElement(cdp, sessionId, resolve, { locator, state, timeout }) {
  if (typeof locator !== "string" || !locator) throw new Error("Selector or ref is required");
  if (!["visible", "hidden", "attached"].includes(state)) {
    throw new Error("State must be visible, hidden, or attached");
  }
  const check = state === "attached" ? function () { return this.isConnected; } : elementVisible;
  await poll(
    async () => {
      let objectId;
      let matches;
      try {
        objectId = await resolve();
        matches = await elementCall(cdp, sessionId, objectId, check);
      } catch (error) {
        if (!isMissingElement(error)) throw error;
        matches = false;
      } finally {
        await releaseObject(cdp, sessionId, objectId);
      }
      return state === "hidden" ? !matches : matches;
    },
    waitTimeout(timeout),
    `${locator} to be ${state}`,
  );
}

function formatEntryValue(value) {
  if (value !== null && typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function serializeResult(result) {
  if (Array.isArray(result)) {
    if (result.length === 0) return "[]";
    const allObjects = result.every(isPlainObject);
    if (allObjects) {
      return result
        .map((item) =>
          Object.entries(item)
            .map(([key, value]) => `${key}: ${formatEntryValue(value)}`)
            .join("\n"),
        )
        .join("\n\n");
    }
    return result
      .map((item) => {
        if (isPlainObject(item)) {
          return Object.entries(item)
            .map(([key, value]) => `${key}: ${formatEntryValue(value)}`)
            .join("\n");
        }
        return typeof item === "string" ? item : JSON.stringify(item);
      })
      .join("\n");
  }
  if (isPlainObject(result)) {
    return Object.entries(result)
      .map(([key, value]) => `${key}: ${formatEntryValue(value)}`)
      .join("\n");
  }
  return String(result);
}

async function listPages(cdp) {
  const { targetInfos } = await cdp.send("Target.getTargets");
  return targetInfos.filter((target) => target.type === "page");
}

export function createRpcHandler({ chromeManager, sessionStore, cdpMux = null, log = () => {} }) {
  async function withSession(cdp, targetId, tabState, callback, { interceptDialogs = false } = {}) {
    const { sessionId } = await cdp.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const dialogs = [];
    let offDialog = null;

    try {
      if (interceptDialogs) {
        offDialog = cdp.on("Page.javascriptDialogOpening", (params, eventSessionId) => {
          if (eventSessionId !== sessionId) return;
          const armed = tabState?.nextDialog || null;
          if (armed && tabState) tabState.nextDialog = null;
          const accept = armed ? Boolean(armed.accept) : false;
          const handleParams = {
            accept,
            ...(armed?.promptText !== undefined ? { promptText: armed.promptText } : {}),
          };
          const record = {
            type: params.type || "alert",
            message: params.message || "",
            action: armed ? (accept ? "accepted" : "dismissed") : "auto-dismissed",
          };
          dialogs.push(record);
          if (tabState) tabState.lastDialog = record;
          cdp.send("Page.handleJavaScriptDialog", handleParams, sessionId, 5000).catch((err) => {
            log("failed to handle JS dialog", err.message);
          });
        });
        await cdp.send("Page.enable", {}, sessionId, 10000);
      }

      return await callback(sessionId, dialogs);
    } finally {
      if (offDialog) offDialog();
      try {
        await cdp.detachFromSession(sessionId);
      } catch {
        // Target may have gone away.
      }
    }
  }

  async function objectIdForLocator(cdp, sessionId, tabState, targetId, locator) {
    if (locator?.startsWith("@")) {
      await ensureRefsCurrent(cdp, sessionId, tabState, targetId, sessionStore.resetTabRefs);
    }
    const info = refInfo(tabState, locator);
    if (info) {
      const { object } = await cdp.send(
        "DOM.resolveNode",
        { backendNodeId: info.backendDOMNodeId },
        sessionId,
        10000,
      );
      return object.objectId;
    }

    const result = await cdp.send(
      "Runtime.evaluate",
      {
        expression: `document.querySelector(${JSON.stringify(locator)})`,
        objectGroup: "agent-web",
      },
      sessionId,
      10000,
    );
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description || result.exceptionDetails.text,
      );
    }
    if (!result.result?.objectId) throw new Error(`No element matches selector: ${locator}`);
    return result.result.objectId;
  }

  async function backendNodeIdForLocator(cdp, sessionId, tabState, targetId, locator) {
    if (locator?.startsWith("@")) {
      await ensureRefsCurrent(cdp, sessionId, tabState, targetId, sessionStore.resetTabRefs);
    }
    const info = refInfo(tabState, locator);
    if (info) return info.backendDOMNodeId;

    const { root } = await cdp.send("DOM.getDocument", {}, sessionId, 10000);
    const { nodeId } = await cdp.send(
      "DOM.querySelector",
      { nodeId: root.nodeId, selector: locator },
      sessionId,
      10000,
    );
    if (!nodeId) throw new Error(`No element matches selector: ${locator}`);
    const { node } = await cdp.send("DOM.describeNode", { nodeId }, sessionId, 10000);
    return node.backendNodeId;
  }

  async function getLocator(cdp, sessionId, tabState, targetId, locator, property) {
    const objectId = await objectIdForLocator(cdp, sessionId, tabState, targetId, locator);
    try {
      const value = await elementCall(
        cdp,
        sessionId,
        objectId,
        function (property) {
          if (property === "text") return this.textContent || "";
          if (property === "value") return "value" in this ? this.value : "";
          if (property === "html") return this.outerHTML || "";
          if (property?.startsWith("attr:")) return this.getAttribute(property.slice(5));
          return this[property] ?? this.getAttribute(property) ?? "";
        },
        property,
      );
      return value ?? "";
    } finally {
      await releaseObject(cdp, sessionId, objectId);
    }
  }

  return async function handleRequest(request, metadata) {
    const rawSessionId = request.sessionId;
    if (typeof rawSessionId !== "string" || !rawSessionId.trim()) {
      throw new Error("sessionId is required");
    }
    const clientSessionId = rawSessionId.trim();
    const params = request.params || {};

    if (request.owner?.type === "codex") assertCodexOwnerEndpoint();

    if (params.tab !== undefined) {
      if (
        !TAB_METHODS.has(request.method) ||
        params.newTab ||
        (request.method === "rawCdp" && params.scope !== "active")
      ) {
        throw new Error("--tab is not supported for this operation");
      }
      if (
        typeof params.tab !== "string" ||
        !sessionStore.peekGroup(clientSessionId)?.targets.has(params.tab)
      ) {
        throw new Error("Target is not owned by this session");
      }
    }

    if (request.method === "daemonStatus") {
      return {
        ...chromeManager.status(),
        cdpClients: cdpMux ? cdpMux.activeClientCount() : 0,
        sessionId: clientSessionId,
        clients: sessionStore.listClients(),
      };
    }

    if (request.method === "status") {
      const group = sessionStore.peekGroup(clientSessionId);
      const cdp = group ? chromeManager.existing() : null;
      const pages = cdp ? await listPages(cdp) : [];
      const ownedPages = group ? pages.filter((page) => group.targets.has(page.targetId)) : [];
      const activePage = ownedPages.find((page) => page.targetId === group?.activeTargetId);

      return {
        ok: true,
        session: clientSessionId,
        tabs: cdp ? ownedPages.length : group?.targets.size || 0,
        activeUrl: activePage?.url || null,
      };
    }

    if (request.method === "listTabs") {
      const group = sessionStore.peekGroup(clientSessionId);
      const cdp = group ? chromeManager.existing() : null;
      if (!group || !cdp) return { tabs: [] };
      const pages = await listPages(cdp);
      const tabs = pages
        .filter((page) => group.targets.has(page.targetId))
        .map((page, index) => ({
          index: index + 1,
          targetId: page.targetId,
          title: page.title || "",
          url: page.url || "",
          active: page.targetId === group.activeTargetId,
        }));
      return { tabs };
    }

    if (request.method === "switchTab") {
      const group = sessionStore.peekGroup(clientSessionId);
      const { targetId } = params;
      if (!group?.targets.has(targetId)) {
        throw new Error("Target is not owned by this session");
      }
      const cdp = chromeManager.existing();
      if (!cdp) throw new Error("Browser is not running");
      metadata.tabId = targetId;
      await cdp.send("Target.activateTarget", { targetId }, null, 10000);
      group.activeTargetId = targetId;
      return { targetId };
    }

    if (request.method === "close") {
      const group = sessionStore.peekGroup(clientSessionId);
      const cdp = group ? chromeManager.existing() : null;
      if (!group || !cdp) return { closed: false };
      const targetId =
        params.tab || (await sessionStore.getActiveTarget(cdp, group, { create: false }));
      if (!targetId) return { closed: false };
      metadata.tabId = targetId;
      await cdp.send("Target.closeTarget", { targetId }, null, 10000);
      sessionStore.removeTarget(group, targetId);
      return { closed: true };
    }

    if (request.method === "closeSession") {
      cdpMux?.closeEndpoint(clientSessionId);
      const group = sessionStore.peekGroup(clientSessionId);
      if (!group) return { closed: 0 };
      const cdp = chromeManager.existing();
      const closed = await sessionStore.closeGroupTargets(cdp, group.id, "session closed by request");
      return { closed };
    }

    if (request.method === "cdpEndpoint") {
      if (!cdpMux) throw new Error("Virtual CDP multiplexer is not enabled");
      if (params.close) {
        return { closed: cdpMux.closeEndpoint(clientSessionId) };
      }
      sessionStore.getGroup(clientSessionId);
      if (request.owner) sessionStore.attachOwner(clientSessionId, request.owner);
      const cdp = await chromeManager.ensure();
      cdpMux.bindChrome(cdp);
      return cdpMux.ensureEndpoint(clientSessionId);
    }

    const owner = sessionStore.getGroup(clientSessionId);
    if (request.owner) sessionStore.attachOwner(clientSessionId, request.owner);
    const cdp = await chromeManager.ensure();
    cdpMux?.bindChrome(cdp);

    if (request.method === "nav") {
      const hadTargets = owner.targets.size;
      const targetId = params.newTab
        ? await sessionStore.createTab(cdp, owner, "about:blank", chromeManager.consumeStartupTargets())
        : params.tab ||
          (await sessionStore.getActiveTarget(cdp, owner, {
            consumeStartupTargets: chromeManager.consumeStartupTargets,
          }));
      metadata.tabId = targetId;
      if (cdpMux && (params.newTab || owner.targets.size > hadTargets)) {
        void cdpMux.announceTargetId(cdp, owner.id, targetId);
      }
      const tabState = sessionStore.getTabState(owner, targetId);
      const dialogs = await withSession(
        cdp,
        targetId,
        tabState,
        async (sessionId, handledDialogs) => {
          await cdp.navigate(sessionId, params.url, 30000);
          return handledDialogs;
        },
        { interceptDialogs: true },
      );
      sessionStore.resetTabRefs(tabState);
      return {
        targetId,
        url: params.url,
        newTab: !!params.newTab,
        ...(dialogs.length > 0 ? { dialogs } : {}),
      };
    }

    if (request.method === "rawCdp") {
      const cdpParams = params.params || {};
      if (!params.method || typeof params.method !== "string") {
        throw new Error("CDP method is required");
      }
      if (typeof cdpParams !== "object" || cdpParams === null || Array.isArray(cdpParams)) {
        throw new Error("CDP params must be a JSON object");
      }

      if (params.scope === "browser") {
        const result = cdpMux
          ? await cdpMux.executeScopedCommand({
              cdp,
              owner,
              method: params.method,
              params: cdpParams,
              sessionId: null,
              timeout: params.timeout || 30000,
            })
          : await cdp.send(params.method, cdpParams, null, params.timeout || 30000);
        return { result };
      }
      if (params.scope === "target" && !sessionStore.ownsTarget(owner.id, params.targetId)) {
        throw new Error("Target is not owned by this session");
      }
    }

    const targetId =
      params.tab ||
      (request.method === "rawCdp" && params.scope === "target" ? params.targetId : null) ||
      (await sessionStore.getActiveTarget(cdp, owner, {
        consumeStartupTargets: chromeManager.consumeStartupTargets,
      }));
    metadata.tabId = targetId;
    const tabState = sessionStore.getTabState(owner, targetId);
    const makeResolve = (sessionId, locator = params.locator) => () =>
      objectIdForLocator(cdp, sessionId, tabState, targetId, locator);

    if (request.method === "dialog") {
      if (params.mode === "next") {
        tabState.nextDialog = {
          accept: Boolean(params.accept),
          ...(params.promptText !== undefined ? { promptText: String(params.promptText) } : {}),
        };
        return { armed: true, accept: Boolean(params.accept) };
      }
      await withSession(cdp, targetId, tabState, async (sessionId) => {
        await cdp.send(
          "Page.handleJavaScriptDialog",
          {
            accept: Boolean(params.accept),
            ...(params.promptText !== undefined ? { promptText: String(params.promptText) } : {}),
          },
          sessionId,
          10000,
        );
      });
      return { handled: true, accept: Boolean(params.accept) };
    }

    if (["click", "hover", "fill", "type", "press", "select", "check", "uncheck"].includes(request.method)) {
      const dialogs = await withSession(
        cdp,
        targetId,
        tabState,
        async (sessionId, handledDialogs) => {
          const resolve = makeResolve(sessionId);
          if (request.method === "click") await clickElement(cdp, sessionId, resolve);
          else if (request.method === "hover") await hoverElement(cdp, sessionId, resolve);
          else if (request.method === "fill") await fillElement(cdp, sessionId, resolve, params.value ?? "");
          else if (request.method === "type") await typeElement(cdp, sessionId, resolve, params.text ?? "");
          else if (request.method === "press") await pressElement(cdp, sessionId, resolve, params.key);
          else if (request.method === "select") await selectElement(cdp, sessionId, resolve, params.value);
          else await checkElement(cdp, sessionId, resolve, request.method === "check");
          return handledDialogs;
        },
        { interceptDialogs: true },
      );
      return { ok: true, ...(dialogs.length > 0 ? { dialogs } : {}) };
    }

    if (request.method === "scroll") {
      if (params.direction && !SCROLL_DIRECTIONS.has(params.direction)) {
        throw new Error(`Invalid scroll direction: ${params.direction}`);
      }
      if (params.amount !== undefined && params.amount !== null) {
        if (!Number.isInteger(params.amount) || params.amount <= 0) {
          throw new Error("Scroll amount must be a positive integer");
        }
      }
      const metrics = await withSession(cdp, targetId, tabState, async (sessionId) =>
        scrollPage(cdp, sessionId, {
          resolve: params.locator ? makeResolve(sessionId) : null,
          direction: params.direction || null,
          amount: params.amount ?? null,
        }),
      );
      return { ok: true, metrics };
    }

    if (request.method === "upload") {
      if (!Array.isArray(params.files) || params.files.length === 0) {
        throw new Error("upload requires at least one file path");
      }
      const resolvedFiles = params.files.map((file) => resolvePath(file));
      for (const file of resolvedFiles) {
        if (!existsSync(file)) throw new Error(`File not found: ${file}`);
      }
      await withSession(cdp, targetId, tabState, async (sessionId) => {
        await uploadFiles(
          cdp,
          sessionId,
          makeResolve(sessionId),
          () => backendNodeIdForLocator(cdp, sessionId, tabState, targetId, params.locator),
          resolvedFiles,
        );
      });
      return { ok: true, files: resolvedFiles };
    }

    if (request.method === "wait") {
      await withSession(cdp, targetId, tabState, (sessionId) =>
        waitForElement(cdp, sessionId, makeResolve(sessionId), params),
      );
      return { ok: true };
    }

    if (request.method === "waitUrl") {
      const timeout = waitTimeout(params.timeout);
      await withSession(cdp, targetId, tabState, async () => {
        if (typeof params.pattern !== "string" || !params.pattern) {
          throw new Error("URL pattern is required");
        }
        const escaped = params.pattern
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        const pattern = new RegExp(`^${escaped.join(".*")}$`);
        await poll(
          async () => {
            const { targetInfo } = await cdp.send("Target.getTargetInfo", { targetId });
            return pattern.test(targetInfo.url);
          },
          timeout,
          `URL ${params.pattern}`,
        );
      });
      return { ok: true };
    }

    if (request.method === "snapshot" || request.method === "read") {
      return withSession(cdp, targetId, tabState, async (sessionId) => {
        if (params.waitFor !== undefined) {
          await waitForElement(cdp, sessionId, makeResolve(sessionId, params.waitFor.locator), params.waitFor);
        }

        if (request.method === "read") {
          const { extractReadableText } = await import("./readability.js");
          const page = await cdp.evaluate(sessionId, `({
            html: document.documentElement.outerHTML,
            baseURI: document.baseURI,
            bodyText: document.body?.innerText ?? "",
          })`);
          return { text: extractReadableText(page) };
        }

        const refContext = await ensureRefsCurrent(
          cdp,
          sessionId,
          tabState,
          targetId,
          sessionStore.resetTabRefs,
        );
        const withinBackendDOMNodeId = params.within
          ? await backendNodeIdForLocator(cdp, sessionId, tabState, targetId, params.within)
          : null;
        const [{ nodes }, { targetInfo }] = await Promise.all([
          cdp.send("Accessibility.getFullAXTree", {}, sessionId, 20000),
          cdp.send("Target.getTargetInfo", { targetId }, null, 10000),
        ]);
        const filters = {
          ...params,
          refContext,
          withinBackendDOMNodeId,
          pageInfo: {
            title: targetInfo?.title || "",
            url: targetInfo?.url || refContext.url || "",
          },
        };
        return params.includeStructure === true
          ? buildSnapshotWithStructure(nodes, tabState, filters)
          : { text: buildSnapshot(nodes, tabState, filters) };
      });
    }

    if (request.method === "get") {
      const value = await withSession(cdp, targetId, tabState, async (sessionId) =>
        getLocator(cdp, sessionId, tabState, targetId, params.locator, params.property || "text"),
      );
      return { value };
    }

    if (request.method === "find") {
      const { ref, dialogs } = await withSession(
        cdp,
        targetId,
        tabState,
        async (sessionId, handledDialogs) => {
          const refContext = await ensureRefsCurrent(
            cdp,
            sessionId,
            tabState,
            targetId,
            sessionStore.resetTabRefs,
          );
          if (tabState.refs.size === 0) {
            const { nodes } = await cdp.send("Accessibility.getFullAXTree", {}, sessionId, 20000);
            buildSnapshot(nodes, tabState, { refContext });
          }
          const matchedRef = findRef(tabState, params);
          if (!matchedRef) throw new Error("No matching element found");
          if (params.action === "click") {
            await clickElement(cdp, sessionId, makeResolve(sessionId, matchedRef));
          }
          return { ref: matchedRef, dialogs: handledDialogs };
        },
        { interceptDialogs: params.action === "click" },
      );
      return { ref, ...(dialogs.length > 0 ? { dialogs } : {}) };
    }

    if (request.method === "eval") {
      const { value, dialogs } = await withSession(
        cdp,
        targetId,
        tabState,
        async (sessionId, handledDialogs) => {
          const expression = `(async () => { return (${params.code}); })()`;
          const val = await cdp.evaluate(sessionId, expression, params.timeout || 30000);
          return { value: val, dialogs: handledDialogs };
        },
        { interceptDialogs: true },
      );
      return {
        value,
        formatted: serializeResult(value),
        ...(dialogs.length > 0 ? { dialogs } : {}),
      };
    }

    if (request.method === "rawCdp") {
      const cdpParams = params.params || {};
      const result = await withSession(cdp, targetId, tabState, async (sessionId) =>
        cdpMux
          ? cdpMux.executeScopedCommand({
              cdp,
              owner,
              method: params.method,
              params: cdpParams,
              sessionId,
              timeout: params.timeout || 30000,
            })
          : cdp.send(params.method, cdpParams, sessionId, params.timeout || 30000),
      );
      return { result };
    }

    if (request.method === "pick") {
      if (typeof params.message !== "string" || !params.message.trim()) {
        throw new Error("pick requires a message");
      }
      const expression = `(${PICK_SCRIPT})(${JSON.stringify(params.message)})`;
      const value = await withSession(cdp, targetId, tabState, async (sessionId) =>
        cdp.evaluate(sessionId, expression, params.timeout || 300000),
      );
      return { value, formatted: serializeResult(value) };
    }

    if (request.method === "screenshot") {
      const data = await withSession(cdp, targetId, tabState, async (sessionId) => {
        let screenshotParams = { format: "png" };
        if (params.fullPage) {
          const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId, 10000);
          const contentSize = metrics.cssContentSize || metrics.contentSize;
          if (!contentSize) throw new Error("Could not determine page size");
          screenshotParams = {
            ...screenshotParams,
            fromSurface: true,
            captureBeyondViewport: true,
            clip: {
              x: 0,
              y: 0,
              width: Math.max(1, Math.ceil(contentSize.width)),
              height: Math.max(1, Math.ceil(contentSize.height)),
              scale: 1,
            },
          };
        }
        const result = await cdp.send(
          "Page.captureScreenshot",
          screenshotParams,
          sessionId,
          params.fullPage ? 20000 : 10000,
        );
        return result.data;
      });
      return { data };
    }

    if (request.method === "dismissCookies") {
      const accept = !params.reject;
      const mainExpression = `(${COOKIE_DISMISS_SCRIPT})(${accept})`;
      const frameExpression = `(${IFRAME_DISMISS_SCRIPT})(${accept})`;
      const result = await withSession(cdp, targetId, tabState, async (sessionId) => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        let clicked = await cdp.evaluate(sessionId, mainExpression, 30000);
        if (clicked.length === 0) {
          const frameTree = await cdp.getFrameTree(sessionId);
          for (const frame of collectFrames(frameTree)) {
            if (frame.url === "about:blank" || frame.url.startsWith("javascript:")) continue;
            if (!/(sp_message|consent|privacy|cmp|sourcepoint|cookie|privacy-mgmt)/.test(frame.url)) {
              continue;
            }
            try {
              const frameResult = await cdp.evaluateInFrame(
                sessionId,
                frame.id,
                frameExpression,
                30000,
              );
              if (frameResult.length > 0) {
                clicked = frameResult;
                break;
              }
            } catch (e) {
              log("frame dismiss failed", e.message);
            }
          }
        }
        return clicked;
      });
      return { clicked: result };
    }

    throw new Error(`Unknown method: ${request.method}`);
  };
}
