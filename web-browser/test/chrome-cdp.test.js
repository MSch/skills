import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { connectPipe } from "../lib/chrome-cdp.js";

const frame = (message) => Buffer.from(`${JSON.stringify(message)}\0`);

test("the CDP pipe assembles split UTF-8 frames and dispatches consecutive replies", async (t) => {
  const readStream = new PassThrough();
  const cdp = connectPipe(new PassThrough(), readStream);
  t.after(() => cdp.close());

  const events = [];
  cdp.on("Test.event", (params) => events.push(params.text));
  const event = frame({ method: "Test.event", params: { text: "café" } });
  const split = event.indexOf(Buffer.from("é")) + 1;
  const firstReply = frame({ id: 1, result: { value: "first" } });
  const secondReply = frame({ id: 2, result: { value: "second" } });

  const first = cdp.send("Runtime.evaluate", {}, null, 1000);
  let secondDelivered = false;
  const second = cdp.send("Runtime.evaluate", {}, null, 1000).then((result) => {
    secondDelivered = true;
    return result;
  });

  readStream.write(event.subarray(0, split));
  assert.deepEqual(events, []);
  readStream.write(Buffer.concat([
    event.subarray(split), firstReply, Buffer.from([0]), secondReply.subarray(0, -1),
  ]));
  assert.deepEqual(await first, { value: "first" });
  assert.deepEqual(events, ["café"]);
  assert.equal(secondDelivered, false);

  readStream.write(Buffer.concat([
    secondReply.subarray(-1), frame({ method: "Test.event", params: { text: "after" } }),
  ]));
  assert.deepEqual(await second, { value: "second" });
  assert.deepEqual(events, ["café", "after"]);
});
