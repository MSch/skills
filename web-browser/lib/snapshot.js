/**
 * Accessibility-tree snapshot formatting, filtering, and stable @eN ref tracking.
 */

const SNAPSHOT_PRESETS = {
  forms: new Set([
    "button",
    "checkbox",
    "combobox",
    "listbox",
    "menuitemcheckbox",
    "menuitemradio",
    "radio",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "textbox",
  ]),
  headings: new Set(["heading"]),
  interactive: new Set([
    "button",
    "checkbox",
    "combobox",
    "link",
    "listbox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "tab",
    "textbox",
  ]),
  links: new Set(["link"]),
};

const VALUE_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "slider",
  "progressbar",
  "meter",
]);

const MAX_VALUE_LENGTH = 120;
const MAX_SNAPSHOT_LOG_DEPTH = 4;

export function axValue(value) {
  if (!value || typeof value !== "object") return null;
  return value.value ?? null;
}

function collapseWhitespace(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function normalizeFilterText(value) {
  return collapseWhitespace(value).toLowerCase();
}

export function extractAxStates(node) {
  const states = [];
  if (!Array.isArray(node.properties)) return states;

  for (const prop of node.properties) {
    const val = axValue(prop.value);
    if (val === null || val === undefined) continue;

    switch (prop.name) {
      case "level":
        if (typeof val === "number" && val > 0) states.push(`level=${val}`);
        break;
      case "checked":
        if (val === "true" || val === true) states.push("checked");
        else if (val === "mixed") states.push("checked=mixed");
        break;
      case "pressed":
        if (val === "true" || val === true) states.push("pressed");
        else if (val === "mixed") states.push("pressed=mixed");
        break;
      case "disabled":
        if (val === true) states.push("disabled");
        break;
      case "readonly":
        if (val === true) states.push("readonly");
        break;
      case "required":
        if (val === true) states.push("required");
        break;
      case "selected":
        if (val === true) states.push("selected");
        break;
      case "expanded":
        if (val === true) states.push("expanded");
        else if (val === false) states.push("collapsed");
        break;
      case "focused":
        if (val === true) states.push("focused");
        break;
      case "invalid":
        if (val && val !== "false") states.push("invalid");
        break;
      default:
        break;
    }
  }
  return states;
}

function interestingAxNode(node) {
  if (!node || node.ignored || !node.backendDOMNodeId) return false;
  const role = axValue(node.role);
  const name = collapseWhitespace(axValue(node.name));
  const value = collapseWhitespace(axValue(node.value));
  return Boolean(
    role &&
      role !== "generic" &&
      role !== "none" &&
      (name || value || role !== "StaticText"),
  );
}

function truncateValue(value) {
  if (value.length <= MAX_VALUE_LENGTH) return value;
  return `${value.slice(0, MAX_VALUE_LENGTH - 1)}…`;
}

function showsValue(entry) {
  return entry.value !== "" && (entry.value !== entry.name || VALUE_ROLES.has(entry.role.toLowerCase()));
}

export function formatSnapshotLine(entry, depth) {
  const parts = [`${"  ".repeat(depth)}${entry.ref}`, entry.role];
  if (entry.name) {
    parts.push(JSON.stringify(entry.name));
  }
  if (showsValue(entry)) {
    parts.push(`value=${JSON.stringify(truncateValue(entry.value))}`);
  }
  if (entry.href) {
    parts.push(`href=${JSON.stringify(entry.href)}`);
  }
  if (entry.states && entry.states.length > 0) {
    parts.push(`[${entry.states.join(", ")}]`);
  }
  return parts.join(" ");
}

function addSnapshotContext(selected, entry, depth) {
  if (depth <= 0) return;

  let ancestor = entry.parent;
  for (let i = 0; ancestor && i < depth; i++) {
    selected.add(ancestor);
    ancestor = ancestor.parent;
  }

  function addDescendants(node, remaining) {
    if (remaining <= 0) return;
    for (const child of node.children) {
      selected.add(child);
      addDescendants(child, remaining - 1);
    }
  }
  addDescendants(entry, depth);
}

function snapshotPresetMatches(entry, preset) {
  if (!preset) return true;
  const roles = SNAPSHOT_PRESETS[preset];
  return roles ? roles.has(entry.role.toLowerCase()) : true;
}

function snapshotEntryMatches(entry, filters) {
  if (filters.role && entry.role.toLowerCase() !== String(filters.role).toLowerCase()) {
    return false;
  }
  if (filters.name) {
    const label = entry.name || entry.value;
    if (!normalizeFilterText(label).includes(normalizeFilterText(filters.name))) {
      return false;
    }
  }
  if (filters.text) {
    const haystack = normalizeFilterText(
      `${entry.role} ${entry.name} ${entry.value} ${(entry.states || []).join(" ")}`,
    );
    if (!haystack.includes(normalizeFilterText(filters.text))) return false;
  }
  return snapshotPresetMatches(entry, filters.preset);
}

function findAxSubtreeNodeId(axNodes, backendDOMNodeId) {
  if (!backendDOMNodeId) return null;
  return axNodes.find((node) => node.backendDOMNodeId === backendDOMNodeId)?.nodeId || null;
}

function descendantNodeIds(axNodes, rootNodeId) {
  if (!rootNodeId) return null;
  const byId = new Map(axNodes.map((node) => [node.nodeId, node]));
  const ids = new Set();

  function visit(nodeId) {
    if (!nodeId || ids.has(nodeId)) return;
    ids.add(nodeId);
    for (const childId of byId.get(nodeId)?.childIds || []) visit(childId);
  }

  visit(rootNodeId);
  return ids;
}

function refNumber(ref) {
  const match = /^@e(\d+)$/.exec(ref);
  return match ? Number(match[1]) : null;
}

function nextRefAfter(refs) {
  let max = 0;
  for (const ref of refs.keys()) {
    const number = refNumber(ref);
    if (number && number > max) max = number;
  }
  return max + 1;
}

function refsByBackendDOMNodeId(refs) {
  const byBackendDOMNodeId = new Map();
  for (const info of refs.values()) {
    if (!info.backendDOMNodeId || byBackendDOMNodeId.has(info.backendDOMNodeId)) continue;
    byBackendDOMNodeId.set(info.backendDOMNodeId, info);
  }
  return byBackendDOMNodeId;
}

function allocateSnapshotRef(tabState, usedRefs) {
  let nextRef = Number.isInteger(tabState.nextRef)
    ? tabState.nextRef
    : nextRefAfter(tabState.refs);

  let ref = `@e${nextRef}`;
  while (usedRefs.has(ref)) {
    nextRef++;
    ref = `@e${nextRef}`;
  }

  tabState.nextRef = nextRef + 1;
  usedRefs.add(ref);
  return ref;
}

export async function currentRefContext(cdp, sessionId, targetId) {
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId, 10000);
  const frame = frameTree?.frame || {};
  const documentKey = `${frame.loaderId || ""}\0${frame.url || ""}`;
  return {
    targetId,
    documentKey,
    url: frame.url || "",
  };
}

export function sameRefContext(left, right) {
  return Boolean(
    left &&
      right &&
      left.targetId === right.targetId &&
      left.documentKey === right.documentKey,
  );
}

export async function ensureRefsCurrent(cdp, sessionId, tabState, targetId, resetTabRefs) {
  const refContext = await currentRefContext(cdp, sessionId, targetId);
  if (tabState.refContext && !sameRefContext(tabState.refContext, refContext)) {
    resetTabRefs(tabState);
  }
  return refContext;
}

export function refInfo(tabState, locator) {
  if (!locator?.startsWith("@")) return null;
  const ref = locator.startsWith("@e") ? locator : `@${locator}`;
  const info = tabState.refs.get(ref);
  if (!info) {
    throw new Error(`Unknown ref ${locator}; run snapshot first`);
  }
  return info;
}

export function findRef(tabState, { role, name }) {
  const normalizedName = name?.toLowerCase();
  for (const info of tabState.refs.values()) {
    if (role && info.role.toLowerCase() !== role.toLowerCase()) continue;
    const label = (info.name || info.value || "").toLowerCase();
    if (normalizedName && !label.includes(normalizedName)) continue;
    return info.ref;
  }
  return null;
}

export function buildSnapshot(axNodes, tabState, filters = {}, onVisibleEntry) {
  const byId = new Map(axNodes.map((node) => [node.nodeId, node]));
  const childIds = new Set();
  for (const node of axNodes) {
    for (const childId of node.childIds || []) childIds.add(childId);
  }

  const roots = axNodes.filter((node) => !childIds.has(node.nodeId));
  const previousRefs = refsByBackendDOMNodeId(tabState.refs);
  tabState.nextRef = Math.max(
    Number.isInteger(tabState.nextRef) ? tabState.nextRef : 1,
    nextRefAfter(tabState.refs),
  );
  const usedRefs = new Set();
  const refs = new Map();
  const entries = [];

  function visit(node, parent) {
    if (!node) return;

    let nextParent = parent;
    if (!node.ignored && interestingAxNode(node)) {
      const previousRef = previousRefs.get(node.backendDOMNodeId);
      const ref =
        previousRef?.ref && !usedRefs.has(previousRef.ref)
          ? previousRef.ref
          : allocateSnapshotRef(tabState, usedRefs);
      previousRefs.delete(node.backendDOMNodeId);
      usedRefs.add(ref);
      const role = axValue(node.role) || "unknown";
      const name = collapseWhitespace(axValue(node.name));
      const value = collapseWhitespace(axValue(node.value));
      const href = filters.includeHrefs && role.toLowerCase() === "link"
        ? axValue(node.properties?.find(({ name }) => name === "url")?.value)
        : null;
      const states = extractAxStates(node);
      const entry = {
        ref,
        backendDOMNodeId: node.backendDOMNodeId,
        nodeId: node.nodeId,
        role,
        name,
        value,
        href,
        states,
        parent,
        children: [],
      };
      if (parent) parent.children.push(entry);
      entries.push(entry);
      refs.set(ref, {
        ref,
        backendDOMNodeId: node.backendDOMNodeId,
        role,
        name,
        value,
      });
      nextParent = entry;
    }

    for (const childId of node.childIds || []) {
      visit(byId.get(childId), nextParent);
    }
  }

  for (const root of roots) visit(root, null);
  tabState.refs = refs;
  if (filters.refContext) tabState.refContext = filters.refContext;

  const scopedNodeIds = filters.withinBackendDOMNodeId
    ? descendantNodeIds(
        axNodes,
        findAxSubtreeNodeId(axNodes, filters.withinBackendDOMNodeId),
      ) || new Set()
    : null;
  const scopeEntries = scopedNodeIds
    ? entries.filter((entry) => scopedNodeIds.has(entry.nodeId))
    : entries;

  const hasFilter = Boolean(filters.role || filters.name || filters.text || filters.preset);
  let matchedEntries = hasFilter
    ? scopeEntries.filter((entry) => snapshotEntryMatches(entry, filters))
    : scopeEntries;

  if (filters.limit !== undefined) matchedEntries = matchedEntries.slice(0, filters.limit);

  const selected = new Set(matchedEntries);
  if (hasFilter) {
    for (const entry of matchedEntries) addSnapshotContext(selected, entry, filters.context || 0);
  }

  const visibleEntries = entries.filter((entry) => selected.has(entry));
  const lines = visibleEntries.map((entry) => {
    let depth = 0;
    let ancestor = entry.parent;
    while (ancestor) {
      if (selected.has(ancestor)) depth++;
      ancestor = ancestor.parent;
    }
    onVisibleEntry?.(entry, depth);
    return formatSnapshotLine(entry, depth);
  });

  if (filters.pageInfo) {
    const title = collapseWhitespace(filters.pageInfo.title);
    const url = filters.pageInfo.url || "";
    const header = title && url ? `# ${title} — ${url}` : `# ${title || url}`;
    if (header !== "# ") lines.unshift(header);
  }

  return lines.join("\n");
}

export function buildSnapshotWithStructure(axNodes, tabState, filters) {
  const nodes = [];
  let omitted = 0;
  const text = buildSnapshot(axNodes, tabState, filters, (entry, depth) => {
    if (depth > MAX_SNAPSHOT_LOG_DEPTH) {
      omitted++;
      return;
    }
    nodes.push({
      ref: entry.ref,
      role: entry.role,
      depth,
      states: entry.states,
      ...(entry.name && { name: "<…>" }),
      ...(showsValue(entry) && { value: "<…>" }),
      ...(entry.href && { href: "<…>" }),
    });
  });
  return { text, structure: { maxDepth: MAX_SNAPSHOT_LOG_DEPTH, nodes, omitted } };
}
