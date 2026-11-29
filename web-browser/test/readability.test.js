import assert from "node:assert/strict";
import { test } from "node:test";
import { withBrowser } from "./browser-fixture.js";

test("read prints article Markdown and falls back to rendered body text", async () => {
  await withBrowser((request) => request.url === "/status" ? `
    <!doctype html>
    <p style="display: none">Hidden copy</p>
    <form><button># Quick status</button></form>
  ` : `
    <!doctype html>
    <title>A Guide to the River Trail</title>
    <base href="../guide/">
    <nav>Site menu</nav>
    <article>
      <h1>A Guide to the River Trail</h1>
      <p>The river trail follows the water through three neighborhoods and offers a
        quiet place to walk before the city wakes up. Along the way, there are benches
        under the trees, a footbridge across the old canal, and clear signs for the
        shortest route back to the station.</p>
      <h2>Planning your walk</h2>
      <p>Bring enough water for the trip, especially if the weather is hot. The
        <a href="map">trail map</a> shows where to refill bottles and where to step off
        the trail for lunch. On weekends, check the route ahead of time because the
        riverside market can make the lower path crowded.</p>
      <p>The north entrance stays open until dusk. Read the notices posted at the gate
        before setting out, and give yourself time to cross the footbridge while there
        is still daylight. The <a href="data:text/html,unsafe-link">gate notice</a>
        lists seasonal closures and alternative crossings.</p>
      <script type="application/json">"Hidden script text"</script>
    </article>
  `, async ({ a, url }) => {
    await a("open", url + "news/river");
    const articleTab = (await a("list-tabs")).split(/\s+/)[2];
    await a("open", url + "status", "--new-tab");
    await a("wait", "button", "--state", "visible");
    assert.equal(await a("read"), "# Quick status");

    await a("wait", "article", "--state", "visible", "--tab", articleTab);
    const markdown = await a("read", "--tab", articleTab);
    assert.match(markdown, /^# A Guide to the River Trail\n\nThe river trail/);
    assert.match(markdown, /^## Planning your walk$/m);
    assert.ok(markdown.includes(`[trail map](${url}guide/map)`));
    assert.match(markdown, /The gate notice lists seasonal closures/);
    assert.doesNotMatch(markdown, /Site menu|Hidden script text|unsafe-link/);
    assert.equal(await a("read"), "# Quick status");
  });
});
