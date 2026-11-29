import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import http from "node:http";
import { test } from "node:test";
import WebSocket from "ws";
import { withBrowser } from "./browser-fixture.js";

function httpUnix(socketPath, path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method, headers: { Host: "localhost" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          // non-JSON response
        }
        resolve({ status: res.statusCode, body, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function connectCdpWs(socketPath, path = "/devtools/browser") {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${socketPath}:${path}`);
    let nextId = 0;
    const pending = new Map();
    const events = [];
    const waiters = [];

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString("utf8"));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
        return;
      }
      if (msg.method) {
        events.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(msg)) {
            const w = waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.res(msg);
          }
        }
      }
    });

    ws.on("close", () => {
      for (const { rej } of pending.values()) rej(new Error("WS closed"));
      pending.clear();
    });

    const client = {
      ws,
      events,
      send(method, params = {}, sessionId = null) {
        return new Promise((res, rej) => {
          const id = ++nextId;
          const msg = { id, method, params, ...(sessionId ? { sessionId } : {}) };
          pending.set(id, { res, rej });
          ws.send(JSON.stringify(msg));
        });
      },
      waitForEvent(pred, timeout = 5000) {
        const existing = events.find(pred);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error("Timed out waiting for CDP event")), timeout);
          waiters.push({ pred, res, timer });
        });
      },
      close() {
        return new Promise((res) => {
          if (ws.readyState === WebSocket.CLOSED) return res();
          ws.once("close", res);
          ws.close();
        });
      },
    };

    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

const fixture = `<!doctype html><title>Mux Test</title><meta charset="utf-8"><p id="ok">Ready</p>`;

test("rawCdp Target.* commands are scoped per session", { timeout: 60000 }, async () => {
  await withBrowser(fixture, async ({ a, b, url }) => {
    await a("nav", url);
    await b("nav", url);
    await a("wait", "#ok", "--state", "visible");
    await b("wait", "#ok", "--state", "visible");

    const tabA = (await a("list-tabs")).split(/\s+/)[2];
    const tabB = (await b("list-tabs")).split(/\s+/)[2];
    assert.notEqual(tabA, tabB);

    // Target.getTargets returns only own targets in both browser and active scopes.
    const targetsA = JSON.parse(await a("cdp", "browser", "Target.getTargets")).targetInfos;
    assert.deepEqual(
      targetsA.filter((t) => t.type === "page").map((t) => t.targetId),
      [tabA],
    );
    const activeTargetsA = JSON.parse(await a("cdp", "Target.getTargets")).targetInfos;
    assert.deepEqual(
      activeTargetsA.filter((t) => t.type === "page").map((t) => t.targetId),
      [tabA],
    );

    // Foreign targets cannot be closed, activated, attached, or inspected via rawCdp.
    await assert.rejects(
      a("cdp", "browser", "Target.closeTarget", JSON.stringify({ targetId: tabB })),
      /not owned/,
    );
    await assert.rejects(
      a("cdp", "browser", "Target.activateTarget", JSON.stringify({ targetId: tabB })),
      /not owned/,
    );
    await assert.rejects(
      a("cdp", "browser", "Target.attachToTarget", JSON.stringify({ targetId: tabB, flatten: true })),
      /not owned/,
    );
    await assert.rejects(
      a("cdp", "browser", "Target.getTargetInfo", JSON.stringify({ targetId: tabB })),
      /not owned/,
    );

    // Target.createTarget registers ownership under the caller's session.
    const created = JSON.parse(
      await a("cdp", "browser", "Target.createTarget", JSON.stringify({ url })),
    );
    assert.ok((await a("list-tabs")).includes(created.targetId));
    assert.ok(!(await b("list-tabs")).includes(created.targetId));

    // Closing own target works and removes it from list-tabs.
    await a("cdp", "browser", "Target.closeTarget", JSON.stringify({ targetId: created.targetId }));
    assert.ok(!(await a("list-tabs")).includes(created.targetId));

    await a("close-session");
    await b("close-session");
  });
});

test("virtual CDP Unix-socket multiplexer isolates targets/events while sharing cookies", { timeout: 60000 }, async () => {
  await withBrowser(fixture, async ({ a, b, url }) => {
    await a("nav", url);
    await b("nav", url);
    await a("wait", "#ok", "--state", "visible");
    await b("wait", "#ok", "--state", "visible");

    const tabA = (await a("list-tabs")).split(/\s+/)[2];
    const tabB = (await b("list-tabs")).split(/\s+/)[2];

    const sockA = await a("cdp-endpoint");
    const sockB = await b("cdp-endpoint");
    assert.notEqual(sockA, sockB);
    assert.equal(statSync(sockA).mode & 0o777, 0o600);

    // HTTP /json/version and /json/list are standard CDP and strictly session-scoped.
    const version = await httpUnix(sockA, "/json/version");
    assert.equal(version.status, 200);
    assert.equal(version.json.webSocketDebuggerUrl, "ws://localhost/devtools/browser");

    const listA = await httpUnix(sockA, "/json/list");
    assert.equal(listA.status, 200);
    assert.deepEqual(listA.json.map((t) => t.id), [tabA]);

    const listB = await httpUnix(sockB, "/json/list");
    assert.equal(listB.status, 200);
    assert.deepEqual(listB.json.map((t) => t.id), [tabB]);

    // Foreign /json/close fails with 404.
    const badClose = await httpUnix(sockA, `/json/close/${tabB}`);
    assert.equal(badClose.status, 404);

    // Connect two browser-scoped virtual CDP WebSocket clients concurrently.
    const wsA = await connectCdpWs(sockA, "/devtools/browser");
    const wsB = await connectCdpWs(sockB, "/devtools/browser");

    // Verify daemon-status reports active virtual CDP clients.
    assert.match(await a("daemon-status"), /cdpClients: 2/);

    // Enable Target discovery on both; each only gets Target.targetCreated for its own tab.
    await wsA.send("Target.setDiscoverTargets", { discover: true });
    await wsB.send("Target.setDiscoverTargets", { discover: true });
    await wsA.waitForEvent((e) => e.method === "Target.targetCreated" && e.params.targetInfo.targetId === tabA);
    await wsB.waitForEvent((e) => e.method === "Target.targetCreated" && e.params.targetInfo.targetId === tabB);
    assert.ok(!wsA.events.some((e) => e.params?.targetInfo?.targetId === tabB));
    assert.ok(!wsB.events.some((e) => e.params?.targetInfo?.targetId === tabA));

    // Session B creates a tab over WS; B sees it, A never sees it.
    const { targetId: tabB2 } = await wsB.send("Target.createTarget", { url });
    await wsB.waitForEvent((e) => e.method === "Target.targetCreated" && e.params.targetInfo.targetId === tabB2);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!wsA.events.some((e) => e.params?.targetInfo?.targetId === tabB2));

    // CLI nav --new on A notifies WS A without notifying WS B.
    await a("nav", url, "--new");
    const tabA2 = (await a("list-tabs")).split("\n").find((l) => l.startsWith("*")).split(/\s+/)[2];
    await wsA.waitForEvent((e) => e.method === "Target.targetCreated" && e.params.targetInfo.targetId === tabA2);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!wsB.events.some((e) => e.params?.targetInfo?.targetId === tabA2));

    // Session A attaches to its own tab, enables Runtime, emits console event -> only A receives it.
    const { sessionId: sidA } = await wsA.send("Target.attachToTarget", { targetId: tabA, flatten: true });
    await wsA.send("Runtime.enable", {}, sidA);
    await wsA.send(
      "Runtime.evaluate",
      { expression: 'document.cookie = "shared_mux=yes; path=/"; console.log("secret-a");', returnByValue: true },
      sidA,
    );
    await wsA.waitForEvent(
      (e) =>
        e.method === "Runtime.consoleAPICalled" &&
        e.sessionId === sidA &&
        e.params.args?.[0]?.value === "secret-a",
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!wsB.events.some((e) => e.method === "Runtime.consoleAPICalled"));

    // WS B cannot use WS A's sessionId or attach to A's target.
    await assert.rejects(
      wsB.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, sidA),
      /Session with given id not found/,
    );
    await assert.rejects(
      wsB.send("Target.attachToTarget", { targetId: tabA, flatten: true }),
      /not owned/,
    );

    // Cookies ARE intentionally shared between A and B via Chrome's shared profile!
    const { sessionId: sidB } = await wsB.send("Target.attachToTarget", { targetId: tabB, flatten: true });
    const cookieRes = await wsB.send(
      "Runtime.evaluate",
      { expression: "document.cookie", returnByValue: true },
      sidB,
    );
    assert.match(cookieRes.result.value, /shared_mux=yes/);

    // Page-direct WebSocket (/devtools/page/<id>) works for owned target and rejects foreign target.
    await assert.rejects(connectCdpWs(sockA, `/devtools/page/${tabB}`), /404/);
    const pageWsA = await connectCdpWs(sockA, `/devtools/page/${tabA}`);
    const pageEval = await pageWsA.send("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    });
    assert.equal(pageEval.result.value, "Mux Test");
    await pageWsA.close();

    // Browser-level Target.setAutoAttach only auto-attaches own tabs.
    const autoWs = await connectCdpWs(sockA, "/devtools/browser");
    await autoWs.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    const attached = await autoWs.waitForEvent(
      (e) => e.method === "Target.attachedToTarget" && e.params.targetInfo.targetId === tabA,
    );
    assert.ok(!autoWs.events.some((e) => e.params?.targetInfo?.targetId === tabB));
    const autoEval = await autoWs.send(
      "Runtime.evaluate",
      { expression: "location.hostname", returnByValue: true },
      attached.params.sessionId,
    );
    assert.equal(autoEval.result.value, "127.0.0.1");
    await autoWs.close();

    await wsA.close();
    await wsB.close();

    // close-session tears down and unlinks the virtual CDP socket.
    await a("close-session");
    assert.equal(existsSync(sockA), false);
    assert.equal(existsSync(sockB), true);
    await b("close-session");
    assert.equal(existsSync(sockB), false);
  });
});

test("connected virtual CDP client keeps its session alive past idle timeout while idle peer expires", { timeout: 30000 }, async () => {
  await withBrowser(
    fixture,
    async ({ a, b, url }) => {
      await a("nav", url);
      await b("nav", url);
      await a("wait", "#ok", "--state", "visible");
      await b("wait", "#ok", "--state", "visible");

      const sockA = await a("cdp-endpoint");
      const wsA = await connectCdpWs(sockA, "/devtools/browser");

      // Wait longer than the 500ms idle timeout: session B should idle-expire, session A must stay alive.
      await new Promise((r) => setTimeout(r, 850));
      assert.match(await b("status"), /tabs: 0/);
      assert.match(await a("status"), /tabs: 1/);

      await wsA.close();
      await a("close-session");
    },
    { extraEnv: { AGENT_WEB_IDLE_TIMEOUT_MS: "500" } },
  );
});
