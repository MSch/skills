/**
 * Per-session groups and per-tab state management.
 * Keeps session-level ownership separate from tab-level snapshot/dialog state.
 */

export function createSessionStore({
  idleTimeoutMs = 0,
  onSessionIdle = null,
  log = () => {},
} = {}) {
  const groups = new Map();
  const targetOwners = new Map();
  const inFlightBySession = new Map();

  function hasIdleTimeout() {
    return Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 && typeof onSessionIdle === "function";
  }

  function clearSessionTimer(group) {
    if (group?.idleTimer) {
      clearTimeout(group.idleTimer);
      group.idleTimer = null;
    }
  }

  function armSessionTimer(sessionId) {
    const group = groups.get(sessionId);
    if (!group) return;
    clearSessionTimer(group);
    if (!hasIdleTimeout()) return;
    if ((inFlightBySession.get(sessionId) || 0) > 0) return;
    group.idleTimer = setTimeout(() => {
      group.idleTimer = null;
      if ((inFlightBySession.get(sessionId) || 0) > 0) return;
      if (!groups.has(sessionId)) return;
      Promise.resolve(onSessionIdle(sessionId)).catch((err) => {
        log(`idle cleanup failed for ${sessionId}:`, err.message);
      });
    }, idleTimeoutMs);
    group.idleTimer.unref();
  }

  function beginRequest(sessionId) {
    if (!sessionId) return;
    inFlightBySession.set(sessionId, (inFlightBySession.get(sessionId) || 0) + 1);
    clearSessionTimer(groups.get(sessionId));
  }

  function endRequest(sessionId) {
    if (!sessionId) return;
    const next = (inFlightBySession.get(sessionId) || 0) - 1;
    if (next <= 0) {
      inFlightBySession.delete(sessionId);
      armSessionTimer(sessionId);
    } else {
      inFlightBySession.set(sessionId, next);
    }
  }

  function inFlightCount(sessionId) {
    return inFlightBySession.get(sessionId) || 0;
  }

  function clear() {
    targetOwners.clear();
    for (const group of groups.values()) {
      clearSessionTimer(group);
      group.targets.clear();
      group.childTargets.clear();
      group.browserContexts.clear();
      group.tabStates.clear();
      group.activeTargetId = null;
    }
    groups.clear();
  }

  function getGroup(sessionId) {
    if (!groups.has(sessionId)) {
      groups.set(sessionId, {
        id: sessionId,
        targets: new Set(),
        childTargets: new Set(),
        browserContexts: new Set(),
        activeTargetId: null,
        tabStates: new Map(),
        idleTimer: null,
      });
    }
    return groups.get(sessionId);
  }

  function peekGroup(sessionId) {
    return groups.get(sessionId) || null;
  }

  function getTabState(group, targetId) {
    if (!group.tabStates.has(targetId)) {
      group.tabStates.set(targetId, {
        targetId,
        refs: new Map(),
        nextRef: 1,
        refContext: null,
        nextDialog: null,
        lastDialog: null,
      });
    }
    return group.tabStates.get(targetId);
  }

  function resetTabRefs(tabState) {
    if (!tabState) return;
    tabState.refs.clear();
    tabState.nextRef = 1;
    tabState.refContext = null;
  }

  function registerTarget(group, targetId, { isPage = true, activate = true } = {}) {
    targetOwners.set(targetId, group.id);
    if (isPage) {
      group.targets.add(targetId);
      if (activate) group.activeTargetId = targetId;
    } else {
      group.childTargets.add(targetId);
    }
  }

  function ownsTarget(sessionId, targetId) {
    if (!targetId) return false;
    const group = groups.get(sessionId);
    if (!group) return false;
    return group.targets.has(targetId) || group.childTargets.has(targetId);
  }

  function ownerOfTarget(targetId) {
    return targetOwners.get(targetId) || null;
  }

  function filterTargetInfos(sessionId, targetInfos) {
    const group = groups.get(sessionId);
    if (!group || !Array.isArray(targetInfos)) return [];
    return targetInfos.filter((info) => {
      if (group.targets.has(info.targetId) || group.childTargets.has(info.targetId)) return true;
      if (info.openerId && (group.targets.has(info.openerId) || group.childTargets.has(info.openerId))) {
        return true;
      }
      if (info.browserContextId && group.browserContexts.has(info.browserContextId)) {
        return true;
      }
      return false;
    });
  }

  function onTargetCreated(params) {
    const info = params.targetInfo;
    if (!info?.targetId) return null;
    if (info.openerId && targetOwners.has(info.openerId)) {
      const groupId = targetOwners.get(info.openerId);
      const group = getGroup(groupId);
      registerTarget(group, info.targetId, {
        isPage: info.type === "page",
        activate: info.type === "page",
      });
      return groupId;
    }
    if (info.browserContextId) {
      for (const group of groups.values()) {
        if (group.browserContexts.has(info.browserContextId)) {
          registerTarget(group, info.targetId, {
            isPage: info.type === "page",
            activate: info.type === "page",
          });
          return group.id;
        }
      }
    }
    return targetOwners.get(info.targetId) || null;
  }

  function onTargetDestroyed(params) {
    const targetId = params.targetId;
    const groupId = targetOwners.get(targetId);
    if (!groupId) return null;
    targetOwners.delete(targetId);
    const group = groups.get(groupId);
    if (!group) return groupId;
    group.targets.delete(targetId);
    group.childTargets.delete(targetId);
    group.tabStates.delete(targetId);
    if (group.activeTargetId === targetId) {
      group.activeTargetId = Array.from(group.targets).at(-1) || null;
    }
    return groupId;
  }

  async function closeStartupTabs(cdp, startupTargetIds) {
    if (!startupTargetIds || startupTargetIds.length === 0) return;
    for (const targetId of startupTargetIds) {
      if (targetOwners.has(targetId)) continue;
      try {
        await cdp.send("Target.closeTarget", { targetId }, null, 5000);
      } catch (e) {
        log("failed to close startup tab", targetId, e.message);
      }
    }
  }

  async function createTab(cdp, group, url = "about:blank", startupTargetIds = [], extraParams = {}) {
    const { targetId } = await cdp.send("Target.createTarget", { url, ...extraParams }, null, 15000);
    registerTarget(group, targetId, { isPage: true, activate: true });
    if (startupTargetIds.length > 0) {
      await closeStartupTabs(cdp, startupTargetIds);
    }
    return targetId;
  }

  async function getActiveTarget(cdp, group, { create = true, consumeStartupTargets = null } = {}) {
    if (group.activeTargetId && group.targets.has(group.activeTargetId)) {
      return group.activeTargetId;
    }
    const fallback = Array.from(group.targets).at(-1);
    if (fallback) {
      group.activeTargetId = fallback;
      return fallback;
    }
    if (!create) return null;
    const startupTargets = consumeStartupTargets ? consumeStartupTargets() : [];
    return createTab(cdp, group, "about:blank", startupTargets);
  }

  function removeTarget(group, targetId) {
    targetOwners.delete(targetId);
    group.targets.delete(targetId);
    group.childTargets.delete(targetId);
    group.tabStates.delete(targetId);
    if (group.activeTargetId === targetId) {
      group.activeTargetId = Array.from(group.targets).at(-1) || null;
    }
  }

  async function closeGroupTargets(cdp, groupId, reason) {
    const group = groups.get(groupId);
    if (!group) return 0;

    clearSessionTimer(group);
    const targetIds = Array.from(group.targets);
    const childIds = Array.from(group.childTargets);
    const contextIds = Array.from(group.browserContexts);
    for (const targetId of [...targetIds, ...childIds]) targetOwners.delete(targetId);
    group.targets.clear();
    group.childTargets.clear();
    group.browserContexts.clear();
    group.tabStates.clear();
    group.activeTargetId = null;
    groups.delete(groupId);

    if (!cdp?.isOpen()) return targetIds.length;
    log(`closing ${targetIds.length} target(s) for ${groupId}: ${reason}`);

    await Promise.allSettled([
      ...targetIds.map(async (targetId) => {
        try {
          await cdp.send("Target.closeTarget", { targetId }, null, 10000);
        } catch (e) {
          log("failed to close target", targetId, e.message);
        }
      }),
      ...contextIds.map(async (browserContextId) => {
        try {
          await cdp.send("Target.disposeBrowserContext", { browserContextId }, null, 10000);
        } catch (e) {
          log("failed to dispose browser context", browserContextId, e.message);
        }
      }),
    ]);
    return targetIds.length;
  }

  function listClients() {
    return Array.from(groups.values()).map((group) => ({
      id: group.id,
      tabs: group.targets.size,
      activeTargetId: group.activeTargetId,
    }));
  }

  return {
    beginRequest,
    endRequest,
    inFlightCount,
    clear,
    getGroup,
    peekGroup,
    getTabState,
    resetTabRefs,
    registerTarget,
    ownsTarget,
    ownerOfTarget,
    filterTargetInfos,
    onTargetCreated,
    onTargetDestroyed,
    closeStartupTabs,
    createTab,
    getActiveTarget,
    removeTarget,
    closeGroupTargets,
    listClients,
  };
}
