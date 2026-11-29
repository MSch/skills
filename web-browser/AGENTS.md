# Engineering Guidelines (`web-browser`)

- **Assert invariants — do not add silent fallbacks.** This is a personal project in a controlled environment. Assert expected environment invariants and fail loudly when an assumption does not hold rather than degrading silently or guessing.
- **Native addon:** Compile `native/pidfd_watcher.c` directly with `cc` against Node's bundled headers via `scripts/ensure-native.js` (no `node-gyp`).
- **Verify changes with tests:** run `AGENT_WEB_HEADLESS=1 node --test test/*.test.js` from this directory after edits.
