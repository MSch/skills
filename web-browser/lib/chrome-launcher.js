import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { connectPipe } from "./chrome-cdp.js";

const CHROME_NAMES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
];

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveChromeBinary() {
  if (process.env.BROWSER_BIN && isExecutable(process.env.BROWSER_BIN)) {
    return process.env.BROWSER_BIN;
  }
  const pathDirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  for (const name of CHROME_NAMES) {
    for (const dir of pathDirs) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  for (const name of CHROME_NAMES) {
    const candidate = join("/usr/bin", name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

function prepareChromeProfile(profileDir) {
  const defaultProfileDir = join(profileDir, "Default");
  ensureDir(defaultProfileDir);

  const preferencesPath = join(defaultProfileDir, "Preferences");
  const preferences = readJson(preferencesPath);
  preferences.translate = { ...(preferences.translate || {}), enabled: false };
  preferences.profile = {
    ...(preferences.profile || {}),
    exit_type: "Normal",
    exited_cleanly: true,
  };
  writeFileSync(preferencesPath, JSON.stringify(preferences));
}

function chromeEnv() {
  const env = { ...process.env };
  delete env.DBUS_SESSION_BUS_ADDRESS;
  return env;
}

export function createChromeManager({ profileDir, headless = false, onDisconnect, onTargetCreated, onTargetDestroyed, log = () => {} }) {
  let proc = null;
  let cdp = null;
  let connecting = null;
  let startupTargetIds = new Set();

  function clear() {
    cdp = null;
    connecting = null;
    startupTargetIds.clear();
    onDisconnect?.();
  }

  function kill() {
    if (cdp) {
      try {
        cdp.close();
      } catch {
        // ignore
      }
      cdp = null;
    }
    if (proc) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      proc = null;
    }
  }

  async function launch() {
    ensureDir(profileDir);
    prepareChromeProfile(profileDir);
    for (const staleFile of [
      "SingletonCookie",
      "SingletonLock",
      "SingletonSocket",
      "DevToolsActivePort",
      "DevToolsActivePort.lock",
    ]) {
      rmSync(join(profileDir, staleFile), { force: true });
    }

    const chromeBinary = resolveChromeBinary();
    if (!chromeBinary) {
      throw new Error("Could not find Chrome; install google-chrome/chromium or set BROWSER_BIN=/path/to/chrome");
    }

    const args = [
      "--remote-debugging-pipe",
      `--user-data-dir=${profileDir}`,
      "--profile-directory=Default",
      "--disable-search-engine-choice-screen",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=ProfilePicker",
      "--disable-blink-features=AutomationControlled",
    ];
    if (headless) args.push("--headless=new");

    // FD 3 = CDP write to Chrome, FD 4 = CDP read from Chrome.
    const child = spawn(chromeBinary, args, {
      env: chromeEnv(),
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    });
    proc = child;

    const conn = connectPipe(child.stdio[3], child.stdio[4]);

    let earlyExitError = null;
    const onEarlyExit = (code, signal) => {
      earlyExitError = new Error(
        `Chrome exited during startup (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
      conn.close();
    };
    child.once("exit", onEarlyExit);

    try {
      await conn.send("Target.setDiscoverTargets", { discover: true }, null, 15000);
      const { targetInfos } = await conn.send("Target.getTargets", {}, null, 10000);
      startupTargetIds = new Set(
        targetInfos.filter((t) => t.type === "page").map((t) => t.targetId),
      );
    } catch (err) {
      child.off("exit", onEarlyExit);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (proc === child) proc = null;
      throw earlyExitError || err;
    }

    child.off("exit", onEarlyExit);
    child.once("exit", () => {
      if (proc === child) proc = null;
      if (cdp === conn) clear();
    });

    conn.on("CDP.closed", () => {
      if (cdp === conn) clear();
    });
    conn.on("CDP.error", () => {
      if (cdp === conn) clear();
    });
    if (onTargetCreated) conn.on("Target.targetCreated", onTargetCreated);
    if (onTargetDestroyed) conn.on("Target.targetDestroyed", onTargetDestroyed);

    cdp = conn;
    log("launched Chrome via pipe, pid =", child.pid);
    return conn;
  }

  async function ensure() {
    if (cdp?.isOpen() && proc && proc.exitCode === null) {
      return cdp;
    }
    if (cdp) {
      try {
        cdp.close();
      } catch {
        // ignore
      }
      clear();
    }
    if (!connecting) {
      connecting = launch().finally(() => {
        connecting = null;
      });
    }
    return connecting;
  }

  function existing() {
    return cdp?.isOpen() && proc && proc.exitCode === null ? cdp : null;
  }

  function consumeStartupTargets() {
    if (startupTargetIds.size === 0) return [];
    const ids = Array.from(startupTargetIds);
    startupTargetIds.clear();
    return ids;
  }

  function status() {
    const up = Boolean(proc && proc.exitCode === null);
    const connected = Boolean(cdp?.isOpen());
    return {
      chromeUp: up,
      chromeConnected: connected,
      chromePid: up ? proc.pid : null,
      transport: "pipe",
      profileDir,
    };
  }

  return {
    ensure,
    existing,
    consumeStartupTargets,
    status,
    kill,
  };
}
