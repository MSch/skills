/**
 * Per-thread session groups and per-tab state management.
 * Keeps thread-level ownership separate from tab-level snapshot/dialog state.
 */

export function createSessionStore({ log = () => {} } = {}) {
  const groups = new Map();
  const targetOwners = new Map();

  function clear() {
    targetOwners.clear();
    for (const group of groups.values()) {
      group.targets.clear();
      group.tabStates.clear();
      group.activeTargetId = null;
    }
  }

  function getGroup(threadId) {
    if (!groups.has(threadId)) {
      groups.set(threadId, {
        id: threadId,
        targets: new Set(),
        activeTargetId: null,
        tabStates: new Map(),
      });
    }
    return groups.get(threadId);
  }

  function peekGroup(threadId) {
    return groups.get(threadId) || null;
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

  function onTargetCreated(params) {
    const info = params.targetInfo;
    if (info?.type === "page" && info.openerId && targetOwners.has(info.openerId)) {
      const groupId = targetOwners.get(info.openerId);
      targetOwners.set(info.targetId, groupId);
      const group = getGroup(groupId);
      group.targets.add(info.targetId);
      group.activeTargetId = info.targetId;
    }
  }

  function onTargetDestroyed(params) {
    const targetId = params.targetId;
    const groupId = targetOwners.get(targetId);
    if (!groupId) return;
    targetOwners.delete(targetId);
    const group = groups.get(groupId);
    if (!group) return;
    group.targets.delete(targetId);
    group.tabStates.delete(targetId);
    if (group.activeTargetId === targetId) {
      group.activeTargetId = Array.from(group.targets).at(-1) || null;
    }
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

  async function createTab(cdp, group, url = "about:blank", startupTargetIds = []) {
    const { targetId } = await cdp.send("Target.createTarget", { url }, null, 15000);
    targetOwners.set(targetId, group.id);
    group.targets.add(targetId);
    group.activeTargetId = targetId;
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
    group.tabStates.delete(targetId);
    if (group.activeTargetId === targetId) {
      group.activeTargetId = Array.from(group.targets).at(-1) || null;
    }
  }

  async function closeGroupTargets(cdp, groupId, reason) {
    const group = groups.get(groupId);
    if (!group) return 0;

    const targetIds = Array.from(group.targets);
    for (const targetId of targetIds) targetOwners.delete(targetId);
    group.targets.clear();
    group.tabStates.clear();
    group.activeTargetId = null;
    groups.delete(groupId);

    if (targetIds.length === 0 || !cdp?.isOpen()) return targetIds.length;
    log(`closing ${targetIds.length} target(s) for ${groupId}: ${reason}`);

    await Promise.allSettled(
      targetIds.map(async (targetId) => {
        try {
          await cdp.send("Target.closeTarget", { targetId }, null, 10000);
        } catch (e) {
          log("failed to close target", targetId, e.message);
        }
      }),
    );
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
    clear,
    getGroup,
    peekGroup,
    getTabState,
    resetTabRefs,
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
