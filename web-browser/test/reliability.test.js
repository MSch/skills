import assert from "node:assert/strict";
import { test } from "node:test";
import { withBrowser } from "./browser-fixture.js";

const fixture = `<!doctype html><meta charset="utf-8">
<style>#cover {position:fixed;inset:0;background:white;z-index:100} button {margin:20px}</style>
<input id="text"><textarea id="area"></textarea>
<button id="button" onclick="window.clicks=(window.clicks||0)+1">Target</button>
<input id="box" type="checkbox">
<select id="select" multiple><option value="a">A</option><option value="b">B</option></select>
<script>if(location.pathname==='/next') { const e=document.createElement('p'); e.id='arrived'; e.textContent='Arrived'; document.body.append(e); } window.events=[];document.addEventListener('keydown', e => events.push([e.key,e.shiftKey,e.ctrlKey]));</script>`;

const activeId = output => output.split("\n").find(line => line.startsWith("*")).split(/\s+/)[2];

test("adversarial browser scenarios", { timeout: 120000 }, async t => {
  await withBrowser(fixture, async ({ a, b, url }) => {
    async function scenario(name, run) {
      await t.test(name, async () => {
        await a("close-session");
        await b("close-session");
        await a("nav", url);
        await a("wait", "#text", "--state", "visible");
        await run();
      });
    }
    await scenario("keyboard editing performs actual selection, deletion, and focus traversal", async () => {
      await a("fill", "#text", "erase me");
      await a("press", "#text", "Control+a");
      await a("press", "#text", "Backspace");
      assert.equal(await a("get", "value", "#text"), "");
      await a("press", "#text", "Shift+a");
      assert.equal(await a("get", "value", "#text"), "A");
      await a("press", "#text", "Tab");
      assert.equal(await a("eval", "document.activeElement.id"), "area");
    });
    await scenario("shifted number keys produce punctuation", async () => {
      await a("press", "#text", "Shift+1");
      assert.equal(await a("get", "value", "#text"), "!");
    });
    await scenario("hover-triggered obstruction cannot silently consume a click", async () => {
      await a("eval", `document.querySelector('#button').addEventListener('mouseenter', () => {
        const cover=document.createElement('div'); cover.id='cover'; document.body.append(cover);
        setTimeout(() => cover.remove(),300);
      }, {once:true})`);
      await a("click", "#button");
      assert.equal(await a("eval", "window.clicks || 0"), "1");
    });
    await scenario("a wrapped inline link can be clicked using its snapshot ref", async () => {
      assert.equal(await a("eval", `(() => {
        const wrapper = document.createElement("div");
        wrapper.style.cssText = "width: 110px; font: 16px/64px monospace";
        const link = document.createElement("a");
        link.href = "/next";
        link.textContent = "Wrapped headline";
        wrapper.append(link);
        document.body.append(wrapper);
        const box = link.getBoundingClientRect();
        const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        return link.getClientRects().length === 2 && !link.contains(hit);
      })()`), "true");
      const snapshot = await a("snapshot", "--role", "link", "--name", "Wrapped headline");
      const ref = snapshot.match(/(@e\d+) link "Wrapped headline"/)?.[1];
      assert.ok(ref, snapshot);
      await a("click", ref);
      await a("wait-url", url + "next");
    });
    await scenario("replaced disabled elements are re-resolved", async () => {
      await a("eval", `(() => {
        const old=document.querySelector('#button'); old.disabled=true;
        setTimeout(() => { const next=old.cloneNode(true); next.disabled=false; old.replaceWith(next); },250);
      })()`);
      await a("click", "#button");
      assert.equal(await a("eval", "window.clicks"), "1");
    });
    await scenario("adding a tab preserves explicit-tab snapshot refs", async () => {
      const first = activeId(await a("list-tabs"));
      await a("snapshot", "--tab", first);
      const ref = await a("find", "role", "button", "ref", "--name", "Target", "--tab", first);
      await a("nav", url, "--new");
      await a("click", ref, "--tab", first);
      assert.equal(await a("eval", "window.clicks", "--tab", first), "1");
    });
    await scenario("concurrent typing in separate tabs stays in the requested tab", async () => {
      const first = activeId(await a("list-tabs"));
      await a("nav", url, "--new");
      const second = activeId(await a("list-tabs"));
      await a("wait", "#text", "--state", "visible");
      for (let i=0;i<8;i++) {
        await Promise.all([
          a("press", "#text", "a", "--tab", first),
          a("press", "#text", "b", "--tab", second),
        ]);
      }
      assert.equal(await a("get", "value", "#text", "--tab", first), "aaaaaaaa");
      assert.equal(await a("get", "value", "#text", "--tab", second), "bbbbbbbb");
    });
    await scenario("visible wait survives full document navigation", async () => {
      await a("eval", `setTimeout(() => location.href=${JSON.stringify(url+'next')},250)`);
      await a("wait", "#arrived", "--state", "visible");
      await a("wait-url", url+'next');
    });
    await scenario("shadow DOM targets respect overlays outside the shadow root", async () => {
      await a("eval", `(() => {
        const host=document.createElement('div'); document.body.append(host);
        host.attachShadow({mode:'open'}).innerHTML='<button onclick="window.shadowClicked=true">Shadow target</button>';
      })()`);
      await a("snapshot");
      const ref=await a("find", "role", "button", "ref", "--name", "Shadow target");
      await a("eval", `(() => {
        const cover=document.createElement('div'); cover.id='cover'; document.body.append(cover);
        setTimeout(() => cover.remove(),350);
      })()`);
      await a("click", ref);
      assert.equal(await a("eval", "window.shadowClicked"), "true");
    });
    await scenario("detached stale refs fail rather than click a replacement", async () => {
      await a("snapshot");
      const ref=await a("find", "role", "button", "ref", "--name", "Target");
      await a("eval", "document.querySelector('#button').replaceWith(document.querySelector('#button').cloneNode(true))");
      await assert.rejects(a("click", ref), /detached|node|object|Timed out/);
      assert.equal(await a("eval", "window.clicks || 0"), "0");
    });
    await scenario("textarea and multiselect retain exact values", async () => {
      await a("fill", "#area", "first\nsecond 🐈");
      assert.equal(await a("get", "value", "#area"), "first\nsecond 🐈");
      await a("select", "#select", "b");
      assert.equal(await a("eval", "JSON.stringify([...document.querySelector('#select').selectedOptions].map(o=>o.value))"), '["b"]');
    });
    await scenario("application-rejected values fail rather than report success", async () => {
      await a("eval", "document.querySelector('#text').addEventListener('input', e => queueMicrotask(() => e.target.value='rejected'))");
      await assert.rejects(a("fill", "#text", "wanted"), /did not retain/);
      await a("eval", "document.querySelector('#select').addEventListener('change', e => e.target.value='a')");
      await assert.rejects(a("select", "#select", "b"), /did not retain/);
    });
    await scenario("closing a tab while waiting fails without opening a replacement", async () => {
      const first = activeId(await a("list-tabs"));
      const pending = assert.rejects(a("wait", "#never", "--state", "visible", "--timeout", "1000", "--tab", first));
      await a("close", "--tab", first);
      await pending;
      assert.equal(await a("list-tabs"), "No tabs");
    });
  });
});
