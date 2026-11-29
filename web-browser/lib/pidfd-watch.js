import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const addonPath = join(root, "build", "Release", "pidfd_watcher.node");

let addon = null;

export function readProcStat(pid) {
  let text;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const closeParen = text.lastIndexOf(")");
  if (closeParen === -1) return null;
  const fields = text.slice(closeParen + 2).trim().split(" ");
  const ppid = Number(fields[1]);
  const startTime = fields[19];
  if (!Number.isInteger(ppid) || !startTime || !/^\d+$/.test(startTime)) {
    return null;
  }
  return { pid: Number(pid), ppid, startTime };
}

export function loadPidfdAddon() {
  if (addon) return addon;
  if (!existsSync(addonPath)) {
    throw new Error(
      `pidfd native addon is not built at ${addonPath}; run node scripts/ensure-native.js`,
    );
  }
  addon = require(addonPath);
  if (typeof addon?.watchPid !== "function") {
    addon = null;
    throw new Error(`pidfd native addon at ${addonPath} does not export watchPid`);
  }
  return addon;
}

export function watchPidExit(pid, startTime, callback) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid owner PID: ${pid}`);
  }
  if (typeof startTime !== "string" || !/^\d+$/.test(startTime)) {
    throw new Error(`Invalid owner startTime for PID ${pid}: ${startTime}`);
  }

  const loaded = loadPidfdAddon();
  const watcher = loaded.watchPid(pid, (status, message) => {
    callback(status === 0 ? null : new Error(message || `pidfd watcher failed: ${status}`));
  });

  // Verify startTime after opening the pidfd to close the PID-reuse race window.
  const stat = readProcStat(pid);
  if (!stat || stat.startTime !== startTime) {
    watcher.close();
    throw new Error(
      `Owner PID ${pid} no longer matches expected startTime ${startTime} (got ${stat?.startTime ?? "gone"})`,
    );
  }

  return watcher;
}
