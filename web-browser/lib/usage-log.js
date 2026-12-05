import { appendFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parse as parseSelector } from "css-what";
import { parse as parseDomain } from "tldts";

export const REDACTED = "<…>";

const HTML_TAGS = new Set(`
  a abbr address area article aside audio b base bdi bdo blockquote body br button
  canvas caption cite code col colgroup data datalist dd del details dfn dialog div
  dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head
  header hgroup hr html i iframe img input ins kbd label legend li link main map
  mark menu meta meter nav noscript object ol optgroup option output p picture pre
  progress q rp rt ruby s samp script search section select slot small source span
  strong style sub summary sup table tbody td template textarea tfoot th thead time
  title tr track u ul var video wbr
`.trim().split(/\s+/));

const ROLES = new Set(`
  alert alertdialog application article banner blockquote button caption cell
  checkbox code columnheader combobox command comment complementary composite
  contentinfo definition deletion dialog directory document emphasis feed figure
  form generic grid gridcell group heading img input insertion landmark link list
  listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox
  menuitemradio meter navigation none note option paragraph presentation progressbar
  radio radiogroup range region roletype row rowgroup rowheader scrollbar search
  searchbox section sectionhead select separator slider spinbutton status strong
  structure subscript suggestion superscript switch tab table tablist tabpanel term
  textbox time timer toolbar tooltip tree treegrid treeitem widget window
`.trim().split(/\s+/));

const INPUT_TYPES = new Set(`
  button checkbox color date datetime-local email file hidden image month number
  password radio range reset search submit tel text time url week
`.trim().split(/\s+/));

const ATTRIBUTES = new Set(`
  alt aria-checked aria-controls aria-current aria-describedby aria-disabled
  aria-expanded aria-haspopup aria-hidden aria-label aria-labelledby aria-live
  aria-pressed aria-selected checked class contenteditable data-test data-testid
  disabled for hidden href id name open placeholder readonly required role selected
  src tabindex title type value
`.trim().split(/\s+/));
const BOOLEAN_ARIA_ATTRIBUTES = new Set([
  "aria-checked", "aria-disabled", "aria-expanded", "aria-hidden", "aria-pressed", "aria-selected",
]);

const PSEUDOS = new Set(`
  active any-link autofill blank checked default defined disabled empty enabled
  first-child first-of-type focus focus-visible focus-within has hover in-range
  indeterminate invalid is lang last-child last-of-type link modal not nth-child
  nth-last-child nth-last-of-type nth-of-type only-child only-of-type open
  optional out-of-range placeholder-shown read-only read-write required root scope
  target user-invalid user-valid valid visited where
`.trim().split(/\s+/));

const PSEUDO_ELEMENTS = new Set([
  "after", "before", "file-selector-button", "first-letter", "first-line", "marker", "part", "placeholder", "selection", "slotted",
]);

const ATTRIBUTE_OPERATORS = {
  any: "*=", element: "~=", end: "$=", equals: "=", hyphen: "|=", not: "!=", start: "^=",
};

const COMBINATORS = {
  adjacent: " + ", child: " > ", "column-combinator": " || ", descendant: " ", parent: " < ", sibling: " ~ ",
};

const NAMED_KEYS = new Set([
  "Enter", "Tab", "Escape", "Backspace", "Delete", "Space", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
  "Home", "End", "PageUp", "PageDown",
]);
const MODIFIERS = new Set(["Alt", "Control", "Ctrl", "Meta", "Shift"]);
const KNOWN_SCHEMES = new Set(["about:", "blob:", "chrome:", "chrome-extension:", "data:", "file:", "javascript:"]);

const require = createRequire(import.meta.url);
let cdpResponseKeys;

export function appendUsage(entry, env = process.env) {
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (!isAbsolute(stateHome)) throw new Error("XDG_STATE_HOME must be absolute");
  const directory = join(stateHome, "agent-web");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  appendFileSync(join(directory, "usage.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

function describeValue(value) {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", items: value.length };
  if (typeof value === "string") return { type: "string", bytes: Buffer.byteLength(value) };
  return { type: typeof value };
}

// Select fields by RPC method. Arbitrary return values contribute only their shape.
function summarizeResult(method, result, params) {
  switch (method) {
    case "nav": return { newTab: result.newTab };
    case "snapshot": return { ...describeValue(result.text), structure: result.structure ?? null };
    case "read": return describeValue(result.text);
    case "get":
    case "eval":
    case "pick": return describeValue(result.value);
    case "rawCdp": {
      const payload = result.result;
      const allowedKeys = getCdpResponseKeys().get(params.method);
      const keys = allowedKeys && payload && typeof payload === "object" && !Array.isArray(payload)
        ? Object.keys(payload).filter((key) => allowedKeys.has(key))
        : [];
      return { ...describeValue(payload), keys, ...(keys.includes("exceptionDetails") && { exception: true }) };
    }
    case "find": return { ref: result.ref };
    case "scroll": return Object.fromEntries(
      ["scrollX", "scrollY", "scrollWidth", "scrollHeight"]
        .filter((key) => Number.isFinite(result.metrics[key]))
        .map((key) => [key, result.metrics[key]]),
    );
    case "upload": return { filesUploaded: result.files.length };
    case "dialog": return { armed: result.armed, handled: result.handled, accept: result.accept };
    case "dismissCookies": return { clicked: result.clicked.length };
    case "close": return { closed: result.closed };
    case "closeSession": return { tabsClosed: result.closed };
    case "cdpEndpoint": return result.closed === undefined ? { open: true } : { closed: result.closed };
    case "status": return {
      daemonRunning: true,
      tabCount: result.tabs,
      activeUrl: result.activeUrl ? redactUrl(result.activeUrl) : null,
    };
    case "listTabs": return {
      tabCount: result.tabs.length,
      activeTabId: result.tabs.find((tab) => tab.active)?.targetId ?? null,
    };
    case "daemonStatus": return {
      daemonRunning: true,
      chromeUp: result.chromeUp,
      chromeConnected: result.chromeConnected,
      sessionCount: result.clients.length,
      cdpClientCount: result.cdpClients,
    };
    default: return null;
  }
}

export function summarizeUsageResult(method, result, params = {}) {
  const summary = summarizeResult(method, result, params);
  return result.dialogs?.length ? { ...summary, dialogCount: result.dialogs.length } : summary;
}

export function summarizeUsageRpcError({ message, code }) {
  if (/^(?:Timed out after \d+ms waiting for an actionable element: )?No element matches selector: /.test(message) ||
      message === "No matching element found") return "no_match";
  if (/^(?:SyntaxError: )?Failed to execute 'querySelector'/.test(message) ||
      message === "DOM Error while querying") return "invalid_selector";
  if (message.startsWith("Unknown ref ")) return "unknown_ref";
  if (/^(?:Timed out after \d+ms|daemon RPC timeout:|CDP timeout:)/.test(message)) return "timeout";
  if (message.startsWith("agent-web browser daemon is not available at ")) return "daemon_unavailable";
  if (message === "Target is not owned by this session") return "tab_not_owned";
  if (message.startsWith("File not found: ")) return "file_not_found";
  if (code || message.startsWith("invalid daemon response: ")) return "daemon_transport_error";
  return "browser_error";
}

export function redactUrl(value, { pattern = false } = {}) {
  if (pattern) {
    // wait-url matches literal URLs with '*' wildcards. Only extract a fixed authority.
    const authority = /^https?:\/\/([^/?#\\]+)/i.exec(value)?.[1];
    if (!authority || authority.includes("*")) return "<pattern>";
    value = `https://${authority}`;
  }
  if (!URL.canParse(value)) return pattern ? "<pattern>" : "<url>";
  const url = new URL(value);
  if (url.protocol === "http:" || url.protocol === "https:") {
    const { domain, isIcann } = parseDomain(url.hostname, { extractHostname: false });
    return isIcann && domain ? domain : "<host>";
  }
  return KNOWN_SCHEMES.has(url.protocol) ? url.protocol : "<url>";
}

export function redactRole(value) {
  return ROLES.has(value.toLowerCase()) ? value : "<role>";
}

export function redactInteger(value) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? value : "<number>";
}

export function redactTabId(value) {
  return /^[a-f\d]{32}$/i.test(value) ? value : "<tab>";
}

export function redactProperty(value) {
  if (["text", "value", "html"].includes(value)) return value;
  if (value.startsWith("attr:")) return ATTRIBUTES.has(value.slice(5)) ? value : "attr:<…>";
  return "<property>";
}

export function redactKey(value) {
  const modifiers = value.split("+");
  const key = modifiers.pop();
  if (!modifiers.every((modifier) => MODIFIERS.has(modifier))) return "<key>";
  if (NAMED_KEYS.has(key)) return value;
  const editingKey = modifiers.includes("Shift") ? /^z$/i : /^[acvxyz]$/i;
  const editing = modifiers.some((modifier) => ["Ctrl", "Control", "Meta"].includes(modifier)) &&
    !modifiers.includes("Alt") && editingKey.test(key);
  if (editing) return value;
  return [...modifiers, /^[a-z\d]$/i.test(key) ? "<char>" : "<key>"].join("+");
}

function getCdpResponseKeys() {
  if (!cdpResponseKeys) {
    const { domains: browser } = require("devtools-protocol/json/browser_protocol.json");
    const { domains: javascript } = require("devtools-protocol/json/js_protocol.json");
    cdpResponseKeys = new Map([...browser, ...javascript].flatMap(({ domain, commands = [] }) =>
      commands.map(({ name, returns = [] }) => [`${domain}.${name}`, new Set(returns.map((field) => field.name))]),
    ));
  }
  return cdpResponseKeys;
}

export function redactCdpMethod(value) {
  return getCdpResponseKeys().has(value) ? value : "<method>";
}

function renderAttribute({ name, action, value, ignoreCase, namespace }) {
  // css-what represents #id and .class as attributes in quirks mode.
  if (ignoreCase === "quirks") return name === "id" ? "#<id>" : ".<class>";
  const attr = name.toLowerCase();
  const prefix = namespace === null ? "" : "<ns>|";
  const safeName = ATTRIBUTES.has(attr) ? attr : "<attr>";
  if (action === "exists") return `[${prefix}${safeName}]`;
  const operator = ATTRIBUTE_OPERATORS[action];
  if (!operator) throw new Error(`Unknown selector attribute action: ${action}`);
  const safeValue = action === "equals" && (
    (attr === "type" && INPUT_TYPES.has(value)) || (attr === "role" && ROLES.has(value)) ||
    (BOOLEAN_ARIA_ATTRIBUTES.has(attr) && ["true", "false"].includes(value))
  ) ? value : REDACTED;
  const caseFlag = ignoreCase === true ? " i" : ignoreCase === false ? " s" : "";
  return `[${prefix}${safeName}${operator}"${safeValue}"${caseFlag}]`;
}

function renderSelectors(groups, depth = 0) {
  if (depth >= 16) return REDACTED;
  return groups.map((group) => group.map((token) => {
    switch (token.type) {
      case "attribute": return renderAttribute(token);
      case "tag": {
        const name = token.name.toLowerCase();
        return `${token.namespace === null ? "" : "<ns>|"}${
          HTML_TAGS.has(name) ? name : name.includes("-") ? "<custom-element>" : "<tag>"
        }`;
      }
      case "universal": return token.namespace === null ? "*" : "<ns>|*";
      case "pseudo":
      case "pseudo-element": {
        const element = token.type === "pseudo-element";
        const name = (element ? PSEUDO_ELEMENTS : PSEUDOS).has(token.name) ? token.name : "<pseudo>";
        const args = Array.isArray(token.data) ? renderSelectors(token.data, depth + 1) : REDACTED;
        return `${element ? "::" : ":"}${name}${token.data === null ? "" : `(${args})`}`;
      }
      default: {
        const combinator = COMBINATORS[token.type];
        if (!combinator) throw new Error(`Unknown selector token: ${token.type}`);
        return combinator;
      }
    }
  }).join("").trim()).join(", ");
}

export function redactLocator(locator) {
  if (/^@e[1-9]\d*$/.test(locator)) return locator;
  if (locator.startsWith("@")) return "<ref>";
  let groups;
  try {
    groups = parseSelector(locator);
  } catch {
    return "<selector-unparsed>";
  }
  return renderSelectors(groups) || "<selector-unparsed>";
}
