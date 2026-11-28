# Web Browser Skill

Zero-dependency Node.js browser automation skill for AI agents. Communicates
with Chrome over `--remote-debugging-pipe` (no loopback debug port) via a
socket-activated per-user daemon.

## Install

Requires Node.js (22+) and `google-chrome-stable`, `google-chrome`, `chromium`,
or `chromium-browser` in `PATH` (or set `BROWSER_BIN`).

From this directory:

```bash
systemctl --user link "$PWD/systemd/agent-web-browser.socket" "$PWD/systemd/agent-web-browser.service"
systemctl --user enable --now agent-web-browser.socket
```

The systemd service uses `mise exec -- node` if `mise` is in `PATH`, and falls
back to `node` directly.

Commands require `AGENT_WEB_SESSION_ID` or `CODEX_THREAD_ID` to scope tabs and
snapshot refs to a session (Codex supplies `CODEX_THREAD_ID` automatically).
For manual use or other harnesses, export a distinct session ID first, and call
`close-session` when finished.

Verify:

```bash
AGENT_WEB_SESSION_ID=test ./bin/agent-web daemon-status
```

## Test

Run `node --test test/*.test.js` from this directory. Integration tests launch
an isolated daemon and Chrome profile against local fixture pages; they require
the same Chrome/display environment as normal use (or set
`AGENT_WEB_HEADLESS=1` for headless runs).
