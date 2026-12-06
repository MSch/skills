---
name: web-browser
description: "Allows interacting with web pages by navigating, reading article text, taking accessibility snapshots, clicking, hovering, filling, typing, scrolling, uploading files, handling JS dialogs, evaluating JavaScript, sending raw CDP commands, streaming events over a per-session virtual CDP Unix socket, taking screenshots, picking elements, and dismissing cookie dialogs. When the agent needs to browse the web, it can use this skill to do so."
license: Stolen from Mario
---

# Web Browser Skill

Minimal browser tools for collaborative site exploration. Commands start the
socket-activated browser daemon on demand (which launches Chrome over a private
`--remote-debugging-pipe`); do not start Chrome manually.

Install notes are in `README.md`.

Each session has its own tabs, active tab, and per-tab snapshot refs.
Use `close-session` when finished (it is a no-op if the
daemon is not running); agent task completion does not automatically close
tabs. Each session expires after 10 minutes without commands or host-reported
conversation activity by default (`AGENT_WEB_IDLE_TIMEOUT_MS`, per session,
paused while commands or an active agent turn are in flight), closing its tabs;
the daemon exits once no active sessions remain.

Note on shared profile & iframes: all sessions share one Chrome profile
(`~/.cache/agent-web/profile`), so cookies and login state persist across
sessions and are visible to concurrent sessions on the same origin. Snapshots
and CSS-selector actions cover the main document (including open shadow DOM via
snapshot refs) but do not traverse cross-origin iframes (use `cdp` for embedded
iframe widgets).

Examples run from this skill directory; use its absolute path from other
directories. Inspect before acting, use observed refs/selectors, and verify the
resulting state. Refresh snapshots after page changes; wait for conditions
rather than fixed delays. Pass `--` to stop option parsing if a positional value
starts with `--`.

## Navigate

```bash
./bin/agent-web nav example.com
./bin/agent-web nav https://example.com --new-tab
```

`open` and `nav` are aliases: reuse the active tab, creating one if needed.
`--new-tab` (alias `--new`) creates and selects a new tab. URLs without a scheme
default to `https://`. Use `wait` after navigation or pass a readiness condition
to `read` or `snapshot`.

## Read Page Content

```bash
./bin/agent-web read
./bin/agent-web read --tab <targetId>
./bin/agent-web read --wait-for 'article h1'
```

Use `read` when you need the page's main text. It extracts the article from
the current page and prints Markdown. If no article is found, it prints the
rendered body text. Use `snapshot` for controls and element refs.

## Snapshot And Actions

```bash
./bin/agent-web snapshot
./bin/agent-web snapshot --role button
./bin/agent-web snapshot --name Submit
./bin/agent-web snapshot --text billing
./bin/agent-web snapshot --role link --name docs
./bin/agent-web snapshot --limit 80
./bin/agent-web click @e2
./bin/agent-web hover @e5
./bin/agent-web fill @e3 "test@example.com"
./bin/agent-web type @e3 " extra"
./bin/agent-web get text @e1
```

`snapshot` prints a `# <title> — <url>` header followed by an accessibility tree
with session/tab-scoped refs (`@e1`), current form values (`value="..."`), and
key states (`[checked]`, `[disabled]`, `[expanded]`/`[collapsed]`, `[selected]`,
`[pressed]`, `[required]`, `[readonly]`, `[invalid]`, `[focused]`, `[level=N]`).
Refresh it after page changes: surviving nodes keep refs, new nodes get refs,
and removed nodes lose refs. Navigation and URL changes invalidate old refs for
that tab; switching tabs preserves each tab's refs.

Snapshot output can be filtered when pages produce long accessibility trees:

```bash
./bin/agent-web snapshot --interactive
./bin/agent-web snapshot --headings
./bin/agent-web snapshot --links
./bin/agent-web snapshot --links --hrefs
./bin/agent-web snapshot --forms
```

`--role <role>` matches an exact accessibility role, case-insensitively.
`--name <text>` matches accessible names; `--text <text>` matches role, name,
value, and states. Both use case-insensitive substring matching; filters
combine. `--limit <n>` limits matched entries before context expansion.

Preset filters are role groups (at most one per call):

- `--interactive`: buttons, links, tabs, menu items, options, and form controls.
- `--headings`: headings.
- `--links`: links.
- `--forms`: buttons and form controls.

`--hrefs` appends `href="..."` to displayed links with a destination reported
by Chrome. Destinations are resolved against the page's base URL.

Use `--context <n>` with a filter to include matching nodes plus up to `n`
visible ancestor levels and `n` visible descendant levels:

```bash
./bin/agent-web snapshot --name checkout --context 2
```

Use `--within <ref|selector>` to print only the accessibility subtree under an
existing ref or CSS selector:

```bash
./bin/agent-web snapshot --within @e14
./bin/agent-web snapshot --within "#settings-modal"
./bin/agent-web snapshot --within "#settings-modal" --interactive
```

Filters affect output, not the full ref map. Omitted entries retain usable refs,
so printed ref numbers may have gaps.

Actions accept snapshot refs or CSS selectors (first match):

```bash
./bin/agent-web click "#submit"
./bin/agent-web hover "#menu-trigger"
./bin/agent-web fill "#email" "test@example.com"
./bin/agent-web type "#search" "query"
./bin/agent-web get attr:href "a.download"
./bin/agent-web find role button click --name "Submit"
./bin/agent-web find role textbox ref --name "Email"
```

`get <property> <ref|selector>` supports `text` (textContent), `value`, `html`
(outerHTML), `attr:<name>`, or a DOM property name with attribute fallback.
`click`, `hover`, `fill`, `type`, and form/keyboard actions scroll into view and
wait up to 5s for a visible, enabled, unobscured target.

- `fill` replaces editable text (standard inputs including date/time/number,
  textareas, and `contenteditable` via trusted CDP text insertion); `""` clears.
  Native input setters support framework-controlled fields. Fill, select, and
  checkbox actions verify the resulting value/state.
- `type` appends character-by-character via real CDP key events (and
  `Input.insertText` for non-ASCII/emoji), triggering `keydown`/`input`/`keyup`
  listeners for search-as-you-type dropdowns and rich editors.

`find role <role> <click|ref> [--name <text>]` takes the first match: exact role
and substring name, both case-insensitive. `click` acts; `ref` prints the ref.
It reuses cached snapshot refs; refresh `snapshot` after page changes.

## Keyboard, Forms, Scrolling, Uploads, Dialogs, And Waits

```bash
./bin/agent-web press "#search" Enter
./bin/agent-web press @e3 Control+a
./bin/agent-web select "#country" AT
./bin/agent-web check "#agree"       # uncheck to clear
./bin/agent-web scroll down          # up|down|left|right|top|bottom [px]
./bin/agent-web scroll "#feed" down 600
./bin/agent-web scroll "#footer"     # scroll element into view
./bin/agent-web upload "#file-input" ./report.pdf
./bin/agent-web dialog next accept   # or: dialog next accept "prompt answer"
./bin/agent-web dialog next dismiss
./bin/agent-web dialog accept        # handle a currently open JS dialog
./bin/agent-web wait "#results" --state visible --timeout 10000
./bin/agent-web wait ".spinner" --state hidden
./bin/agent-web wait "#data" --state attached
./bin/agent-web wait-url 'https://example.com/results*'
./bin/agent-web snapshot --wait-for '#results' --interactive
./bin/agent-web read --wait-for '.spinner' --state hidden --timeout 10000
```

`press` focuses the element. Keys: letters/digits, Enter, Tab, Escape, Backspace,
Delete, Space, arrows, Home/End, PageUp/PageDown; combine with
Control/Ctrl, Alt, Meta, Shift using `+` (Shift+digits uses US punctuation).
Use CDP for other keys.
`select` chooses one native option by value (including in multi-selects).
`check`/`uncheck` are idempotent and support native checkboxes.
`upload` sets local files on `<input type="file">` via `DOM.setFileInputFiles`.

JavaScript dialogs (`alert`, `confirm`, `prompt`) triggered during an action are
automatically dismissed by default so commands never hang, and the CLI reports
the dialog message and type. To accept or supply prompt text, run
`dialog next accept [prompt-text]` right before triggering the action; use
`dialog accept` / `dialog dismiss` to handle a dialog already open on the page.

Waits default to 10s; `--timeout <ms>` accepts 0–300000 (0 checks once).
Visible means a nonempty layout box without hidden/collapsed visibility; hidden
also accepts a missing/detached element. Attached means the element is connected
to the DOM, regardless of visibility. Prefer CSS selectors for elements that
will appear/disappear; unknown/stale refs fail. `wait-url` matches the full URL
with `*` wildcards; other characters are literal. Timeouts fail explicitly.

`snapshot` and `read` accept `--wait-for <ref|selector>` to check a condition
on the selected tab before inspecting it. The default `--state` is `visible`.
They accept the same states and timeout as `wait`.

## Evaluate JavaScript

```bash
./bin/agent-web eval 'document.title'
./bin/agent-web eval 'JSON.stringify([...document.links].map(a => ({text: a.textContent, href: a.href})))'
```

Evaluates an expression in the active tab; supports `await` and page mutations.
For statements, use an async IIFE: `(async () => { /* ... */ return value; })()`.
Use shell single quotes. Output is human-formatted (primitives, arrays, and
objects, with nested structures JSON-encoded); return `JSON.stringify(...)` when
you need exact machine-parseable JSON.

## Raw CDP And Virtual CDP Multiplexer

```bash
./bin/agent-web cdp <Domain.method> [json-params]
./bin/agent-web cdp browser <Domain.method> [json-params]
./bin/agent-web cdp target <targetId> <Domain.method> [json-params]
./bin/agent-web cdp-endpoint [--json|--close]
```

Send a raw Chrome DevTools Protocol command. By default, commands run against
this session's active tab:

```bash
./bin/agent-web cdp Runtime.evaluate '{"expression":"document.title","returnByValue":true}'
./bin/agent-web cdp Page.getLayoutMetrics
```

Use `browser` for browser-level CDP commands:

```bash
./bin/agent-web cdp browser Browser.getVersion
```

Use `target` to send a command to a specific tab owned by this session:

```bash
./bin/agent-web list-tabs
./bin/agent-web cdp target <targetId> Runtime.evaluate '{"expression":"location.href","returnByValue":true}'
```

Pass `-` as the params argument to read JSON from stdin:

```bash
printf '%s\n' '{"expression":"document.body.innerText","returnByValue":true}' \
  | ./bin/agent-web cdp Runtime.evaluate -
```

Output is raw JSON from CDP. `Target.*` methods (`Target.getTargets`,
`Target.createTarget`, `Target.attachToTarget`, `Target.closeTarget`,
`Target.activateTarget`, `Target.getTargetInfo`) are automatically scoped to
this session so clients never see or disturb other sessions' tabs while still
sharing Chrome's profile and cookies.

### Persistent CDP Endpoint (Events & Scripts)

Use `cdp-endpoint` whenever you need a **persistent CDP WebSocket**—for example
to stream console logs, uncaught exceptions, or `Network.*` traffic while pages
run, record traces, or drive a multi-step flow from a Node/Python script without
shell-quoting individual CLI calls:

```bash
SOCK="$(./bin/agent-web cdp-endpoint)"
curl --unix-socket "$SOCK" http://localhost/json/list
./bin/agent-web cdp-endpoint --json   # prints { socketPath, browserWsUrl }
./bin/agent-web cdp-endpoint --close  # close & unlink this session's socket
```

The returned `0600` Unix socket speaks standard CDP HTTP + WebSocket
(`/json/version`, `/json/list`, `/json/new`, `/json/close/<id>`,
`/devtools/browser`, and `/devtools/page/<targetId>`), scoped strictly to this
session's targets and events while sharing Chrome's cookies/profile.

Connect directly from Node (`ws` is already installed in this skill directory;
note the `:` between the socket path and the WS route in `ws+unix://`):

```js
import WebSocket from "ws";

// Page-scoped (no sessionId needed) — or use :/devtools/browser for multi-tab
const ws = new WebSocket(`ws+unix://${sock}:/devtools/page/${targetId}`);
ws.on("open", () => {
  ws.send(JSON.stringify({ id: 1, method: "Runtime.enable" }));
  ws.send(JSON.stringify({ id: 2, method: "Network.enable" }));
});
ws.on("message", (data) => console.log(data.toString()));
```

A `cdp-endpoint` WebSocket coexists with normal CLI commands in the same
session (e.g., stream `Network`/`Runtime` events on the socket while running
`agent-web click` or `agent-web nav`). Active WebSocket connections keep the
session alive; `close-session` or session idle cleanup tears down and unlinks
the socket.

## Screenshot

```bash
./bin/agent-web screenshot
./bin/agent-web screenshot page.png
./bin/agent-web screenshot --full-page
```

Writes a PNG and prints its path; uses a temporary file if no path is supplied.

- Default: current viewport
- `--full-page`: captures full document height

## Tabs

```bash
./bin/agent-web list-tabs
./bin/agent-web switch-tab <targetId>
./bin/agent-web close
./bin/agent-web close-session
```

`list-tabs` lists this session's tabs with their target IDs; `*` marks the active
tab. Use an ID from that list with `switch-tab` to activate it for subsequent
commands. Switching to another session's tab is rejected. Each tab keeps its own
snapshot refs across tab switches. Popups opened from an owned tab (e.g.
`target="_blank"` or `window.open`) are automatically adopted into the same
session and become its active tab.

`close` closes the current tab; `close-session` closes all tabs owned by this
session.

Pass `--tab <targetId>` (either before the command or among its options) to page
commands (navigation, reading, snapshots, actions, scroll, upload, dialog, waits, eval,
screenshots, picking, cookie dismissal, close, or active-tab CDP) to target an
owned tab without changing the default active tab. Refs belong to that tab's
snapshot; use the same `--tab` for subsequent ref actions. Not supported with
`--new-tab` (`--new`), `cdp browser`, `cdp target`, or session/tab-management commands.

## Let The User Pick Elements

```bash
./bin/agent-web pick "Click the submit button"
```

Waits for user selection (up to 5 minutes). Click finishes a single selection;
Cmd/Ctrl+click adds selections, Enter finishes, Esc cancels. Prints element
metadata (tag, id, class, text, HTML, ancestry), not snapshot refs.

## Dismiss Cookie Dialogs

```bash
./bin/agent-web dismiss-cookies          # Accept cookies
./bin/agent-web dismiss-cookies --reject # Reject cookies (where possible)
```

Best-effort cookie dialog handling, including iframe attempts. Accepts by
default; `--reject` tries rejection. Reports what it clicked or that none was
found.

## Status

```bash
./bin/agent-web status
./bin/agent-web daemon-status
```

`status` reports this session ID, tab count, and active URL. `daemon-status`
reports Chrome connectivity/transport/PID/profile and all tracked sessions.
Neither command starts the daemon if it is stopped.
