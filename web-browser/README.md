# Web Browser Skill

Minimal Node.js browser automation skill for AI agents. Communicates with Chrome
over `--remote-debugging-pipe` (no loopback debug port) via a socket-activated
per-user daemon, and can multiplex session-scoped virtual CDP Unix sockets
(`agent-web cdp-endpoint`) for external CDP clients.

## Install

Requires Node.js (22+), `pnpm`, and `google-chrome-stable`, `google-chrome`,
`chromium`, or `chromium-browser` in `PATH` (or set `BROWSER_BIN`).

From this directory:

```bash
pnpm install
systemctl --user link "$PWD/systemd/agent-web-browser.socket" "$PWD/systemd/agent-web-browser.service"
systemctl --user enable --now agent-web-browser.socket
```

The systemd service uses `mise exec -- node` if `mise` is in `PATH`, and falls
back to `node` directly.

Commands resolve a browser session ID automatically from the first non-empty
environment variable in this order:

1. `AGENT_WEB_SESSION_ID` (explicit override)
2. `CODEX_THREAD_ID` (Codex)
3. `CLAUDE_CODE_SESSION_ID` (Claude Code)
4. `ANTIGRAVITY_CONVERSATION_ID` (Antigravity)
5. `TMUX` + `TMUX_PANE` (tmux fallback, scoped as `tmux:<serverPid>:<pane>`)

Tabs and snapshot refs are scoped to that session ID. Outside a supported agent
or tmux pane, export `AGENT_WEB_SESSION_ID` first, and call `close-session`
when finished.

Verify:

```bash
AGENT_WEB_SESSION_ID=test ./bin/agent-web daemon-status
```

## Test

Run `node --test test/*.test.js` from this directory. Integration tests launch
an isolated daemon and Chrome profile against local fixture pages; they require
the same Chrome/display environment as normal use (or set
`AGENT_WEB_HEADLESS=1` for headless runs).
