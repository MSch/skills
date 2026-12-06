# Web Browser Skill

Minimal Node.js browser automation skill for AI agents. Communicates with Chrome
over `--remote-debugging-pipe` (no loopback debug port) via a socket-activated
per-user daemon, and can multiplex session-scoped virtual CDP Unix sockets
(`agent-web cdp-endpoint`) for external CDP clients.

## Install

Requires Node.js (22+), `pnpm`, a C compiler (`cc`) for the native `pidfd`
watcher addon, and `google-chrome-stable`, `google-chrome`, `chromium`, or
`chromium-browser` in `PATH` (or set `BROWSER_BIN`).

From this directory:

```bash
pnpm install
pnpm run ensure:native
systemctl --user link "$PWD/systemd/agent-web-browser.socket" "$PWD/systemd/agent-web-browser.service"
systemctl --user enable --now agent-web-browser.socket
```

The systemd service builds `build/Release/pidfd_watcher.node` via
`scripts/ensure-native.js` if needed and uses `mise exec -- node` when `mise`
is in `PATH` (or `node` directly otherwise).

Commands resolve a browser session ID automatically from the first non-empty
source in this order:

1. `AGENT_WEB_SESSION_ID` (explicit override, used as-is)
2. `CODEX_THREAD_ID` (Codex, scoped as `codex:<threadId>`). The client sends the
   thread ID. The browser daemon uses its own `CODEX_HOME` (default `~/.codex`)
   to locate `app-server-control/app-server-control.sock` and polls `thread/read`
   every 30s. If that server cannot find the thread or is unavailable, the daemon
   checks Codex Desktop's app-tools sockets in `/tmp/codex-app-tools-<uid>` for
   hosted Dot threads. `AGENT_WEB_CODEX_APP_TOOLS_DIR` can override that directory
   in the daemon's environment. Both lookups use a fresh connection for each poll.
   The daemon uses `active`/`idle` status and `updatedAt` to manage tab lifetime.
3. `CLAUDE_CODE_SESSION_ID` (Claude Code, scoped as `claude:<sessionId>`)
4. `ANTIGRAVITY_CONVERSATION_ID` (Antigravity, scoped as
   `antigravity:<conversationId>`; requires `ANTIGRAVITY_LS_ADDRESS` and
   `ANTIGRAVITY_CSRF_TOKEN`, polled every 30s via `GetConversation` to keep
   running/recently-updated conversations alive and close tabs immediately on
   archive, deletion, or server exit)
5. tmux pane systemd scope (`TMUX` + `TMUX_PANE` + `tmux-spawn-<uuid>.scope`
   in `/proc/self/cgroup`, scoped as `tmux:<uuid>` and watched via `pidfd` on
   the pane root process so closing the pane immediately closes its tabs)

Tabs and snapshot refs are scoped to that session ID. Outside a supported agent
or tmux pane, export `AGENT_WEB_SESSION_ID` first, and call `close-session`
when finished (no-op without waking the daemon when `browserd` is not running).

Verify:

```bash
AGENT_WEB_SESSION_ID=test ./bin/agent-web daemon-status
```

## Usage analytics

Each CLI invocation appends a JSON line to
`${XDG_STATE_HOME:-$HOME/.local/state}/agent-web/usage.jsonl`. Records include the
start time (`ts`), exact `command` spelling, redacted `argv` in the original
order, resolved `sessionId`, actual `tabId`, command outcome (`ok`), and a
redacted `result` summary. IDs are recorded verbatim when available.
Invocations without a resolved session or target tab use `null` for the
corresponding field.

A failed selector lookup records `{"error":"no_match"}`. A successful `get`
that returns text records its type and UTF-8 byte count, such as
`{"type":"string","bytes":13}`. Other results can include a returned element
ref, a tab count, or the number of files uploaded. A successful command with
no additional result data uses `null`.

Snapshot summaries include `structure.nodes` in display order, with each
node's ref, role, depth, states, and placeholders for displayed names, values,
and link destinations. Depth starts at `0` and the log includes depths through `4`.
`structure.omitted` counts the deeper nodes from the printed snapshot.
CDP summaries include `keys`, the top-level response keys defined for the
called method and present in the reply.

Navigation URLs are reduced to their registrable domains. Selectors keep their
structure, with placeholders for CSS IDs, classes, and free-form values. The log
also masks JavaScript, form values, CDP payloads, and paths. Result summaries
omit raw page content, output values, and error messages. A log write failure
is reported on stderr and makes the CLI exit nonzero.

```bash
jq -c 'select(.sessionId == "my-session")' \
  "${XDG_STATE_HOME:-$HOME/.local/state}/agent-web/usage.jsonl"
```

## Test

Run `node --test test/*.test.js` from this directory. Integration tests launch
an isolated daemon and Chrome profile against local fixture pages; they require
the same Chrome/display environment as normal use (or set
`AGENT_WEB_HEADLESS=1` for headless runs).
