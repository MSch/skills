---
name: web-browser
description: "Allows interacting with web pages by navigating, evaluating JavaScript, sending raw CDP commands, taking screenshots, picking elements, and dismissing cookie dialogs. When the agent needs to browse the web, it can use this skill to do so."
license: Stolen from Mario
---

# Web Browser Skill

Minimal browser tools for collaborative site exploration. Commands start the
socket-activated browser daemon on demand; do not start Chrome manually.

Install notes are in `README.md`.

`CODEX_THREAD_ID` is required and identifies the browser session. Each Codex
thread, including each subagent, has its own tabs, active tab, and snapshot refs.
Commands without it fail rather than share a fallback session. Use
`close-session` when finished; task completion does not automatically close tabs.
The daemon exits after 10 minutes without commands by default (global, not per thread).
Examples run from this skill directory; use its absolute path from other directories.
Inspect before acting, use observed refs/selectors, and verify the resulting state.
Refresh snapshots after page changes; wait for conditions rather than fixed delays.

## Navigate

```bash
./bin/agent-web nav example.com
./bin/agent-web nav https://example.com --new
```

`open` and `nav` are aliases: reuse the active tab, creating one if needed.
`--new` creates and selects a new tab. URLs without a scheme default to
`https://`. Navigation does not wait for page readiness; use `wait` then `snapshot`.

## Snapshot And Actions

```bash
./bin/agent-web snapshot
./bin/agent-web snapshot --role button
./bin/agent-web snapshot --name Submit
./bin/agent-web snapshot --text billing
./bin/agent-web snapshot --role link --name docs
./bin/agent-web snapshot --limit 80
./bin/agent-web click @e2
./bin/agent-web fill @e3 "test@example.com"
./bin/agent-web get text @e1
```

`snapshot` prints an accessibility tree with thread/tab-scoped refs (`@e1`). Refresh
it after page changes: surviving nodes keep refs, new nodes get refs, and removed
nodes lose refs. Navigation, URL changes, and tab switches invalidate old refs.

Snapshot output can be filtered when pages produce long accessibility trees:

```bash
./bin/agent-web snapshot --interactive
./bin/agent-web snapshot --headings
./bin/agent-web snapshot --links
./bin/agent-web snapshot --forms
```

`--role <role>` matches an exact accessibility role, case-insensitively.
`--name <text>` matches accessible names; `--text <text>` matches role plus
name. Both use case-insensitive substring matching; filters combine.
`--limit <n>` limits matched entries before context expansion.

Preset filters are role groups:

- `--interactive`: buttons, links, tabs, menu items, options, and form controls.
- `--headings`: headings.
- `--links`: links.
- `--forms`: buttons and form controls.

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
./bin/agent-web fill "#email" "test@example.com"
./bin/agent-web get attr:href "a.download"
./bin/agent-web find role button click --name "Submit"
./bin/agent-web find role textbox ref --name "Email"
```

`get <property> <ref|selector>` supports `text` (textContent), `value`, `html`
(outerHTML), `attr:<name>`, or a DOM property name with attribute fallback.
`click`, `fill`, and form/keyboard actions scroll into view and wait up to 5s
for a visible, enabled, unobscured target. `fill` replaces editable text (including
contenteditable); `""` clears. Native input setters support framework-controlled
fields. Fill, select, and checkbox actions verify the resulting value/state.

`find role <role> <click|ref> [--name <text>]` takes the first match: exact role
and substring name, both case-insensitive. `click` acts; `ref` prints the ref.
Only `click` is interpreted as an action; other action strings also return a
ref. It reuses cached snapshot refs; refresh `snapshot` after page changes.

## Keyboard, Forms, And Waits

```bash
./bin/agent-web press "#search" Enter
./bin/agent-web press @e3 Control+a
./bin/agent-web select "#country" AT
./bin/agent-web check "#agree"       # uncheck to clear
./bin/agent-web wait "#results" --state visible --timeout 10000
./bin/agent-web wait ".spinner" --state hidden
./bin/agent-web wait-url 'https://example.com/results*'
```

`press` focuses the element. Keys: letters/digits, Enter, Tab, Escape, Backspace,
Delete, Space, arrows, Home/End, PageUp/PageDown; combine with
Control/Ctrl, Alt, Meta, Shift using `+` (Shift+digits uses US punctuation).
Use CDP for other keys.
`select` chooses one native option by value (including in multi-selects).
`check`/`uncheck` are idempotent and support native checkboxes.

Waits default to 10s; `--timeout <ms>` accepts 0–300000 (0 checks once).
Visible means a nonempty layout box without hidden/collapsed visibility; hidden
also accepts a missing/detached element. Prefer CSS selectors for elements that
will appear/disappear; unknown/stale refs fail. `wait-url` matches the full URL
with `*` wildcards; other characters are literal. Timeouts fail explicitly.

## Evaluate JavaScript

```bash
./bin/agent-web eval 'document.title'
./bin/agent-web eval 'JSON.stringify([...document.links].map(a => ({text: a.textContent, href: a.href})))'
```

Evaluates an expression in the active tab; supports `await` and page mutations.
For statements, use an async IIFE: `(async () => { /* ... */ return value; })()`.
Use shell single quotes. Output is human-formatted; return `JSON.stringify(...)`
for structured data, especially arrays of primitives or nested objects.

## Raw CDP

```bash
./bin/agent-web cdp <Domain.method> [json-params]
./bin/agent-web cdp browser <Domain.method> [json-params]
./bin/agent-web cdp target <targetId> <Domain.method> [json-params]
```

Send a raw Chrome DevTools Protocol command. By default, commands run against
this thread's active tab:

```bash
./bin/agent-web cdp Runtime.evaluate '{"expression":"document.title","returnByValue":true}'
./bin/agent-web cdp Page.getLayoutMetrics
```

Use `browser` for browser-level CDP commands:

```bash
./bin/agent-web cdp browser Browser.getVersion
```

Use `target` to send a command to a specific tab owned by this thread:

```bash
./bin/agent-web list-tabs
./bin/agent-web cdp target <targetId> Runtime.evaluate '{"expression":"location.href","returnByValue":true}'
```

Pass `-` as the params argument to read JSON from stdin:

```bash
printf '%s\n' '{"expression":"document.body.innerText","returnByValue":true}' \
  | ./bin/agent-web cdp Runtime.evaluate -
```

Output is raw JSON from CDP. `cdp target` requires the selected target to belong
to this thread. Raw CDP methods and parameters are otherwise unrestricted;
browser-scoped calls can access all tabs.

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

`list-tabs` lists this thread's tabs with their target IDs; `*` marks the active
tab. Use an ID from that list with `switch-tab` to activate it for subsequent
commands. Switching to another thread's tab is rejected. After switching tabs,
take a new snapshot before using refs.

`close` closes the current tab; `close-session` closes all tabs owned by this
thread.

Append `--tab <targetId>` to page commands (navigation, snapshots, actions, waits,
eval, screenshots, picking, cookie dismissal, close, or active-tab CDP) to target
an owned tab without changing the default active tab. Refs belong to that tab's
snapshot; use the same `--tab` for subsequent ref actions. Opening another tab
preserves these refs. Not supported with
`--new`, `cdp browser`, `cdp target`, or session/tab-management commands.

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
default; `--reject` tries rejection. Reports what it clicked or that none was found.

## Status

```bash
./bin/agent-web status
./bin/agent-web daemon-status
```

`status` reports this thread ID, tab count, and active URL. `daemon-status`
reports Chrome connectivity/profile/port and all tracked thread sessions.
