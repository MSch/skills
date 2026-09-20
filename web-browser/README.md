# Web Browser Skill

## Install

Requires `google-chrome-stable`, `google-chrome`, `chromium`, or
`chromium-browser` in `PATH`.

From this directory:

```bash
systemctl --user link "$PWD/systemd/agent-web-browser.socket" "$PWD/systemd/agent-web-browser.service"
systemctl --user enable --now agent-web-browser.socket
```

Commands require `CODEX_THREAD_ID`, which Codex supplies to spawned processes.
For manual use, export a distinct value for your browser session first. Tabs are
scoped to that ID; use `close-session` to release them when finished.

Verify from a Codex thread:

```bash
./bin/agent-web daemon-status
```

## Test

Run `node --test test/*.test.js` from this directory. Integration tests launch
an isolated daemon and Chrome profile against local fixture pages; they require
the same Chrome/display environment as normal use.
