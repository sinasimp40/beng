import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { deliveredStock, watchOrderDelivery } from "./order-delivery";

const orderId = "receipt-1";
const completed = { orderId, status: "completed", sentStock: "item one\nitem two" };

test("immediate delivery preserves stock formatting and skips empty or refunded stock", () => {
  assert.equal(deliveredStock(completed), completed.sentStock);
  assert.equal(deliveredStock({ ...completed, sentStock: " " }), null);
  assert.equal(deliveredStock({ ...completed, status: "refunded" }), null);
});

test("receipt follows delayed fulfillment beyond 30 seconds, then stops", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: string[] = [];
  let calls = 0;
  const request = t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 2) throw new Error("offline");
    if (calls === 3) return new Response(null, { status: 503 });
    return Response.json(calls === 9 ? completed : { orderId, status: "fulfilling" });
  });
  const stop = watchOrderDelivery(orderId, {}, stock => events.push(stock), () => events.push("unavailable"));
  t.after(stop);
  await setImmediate();
  for (let seconds = 0; seconds < 60; seconds++) {
    t.mock.timers.tick(1000);
    await setImmediate();
    if (seconds < 30) assert.deepEqual(events, []);
  }
  assert.equal(calls, 9);
  assert.deepEqual(events, [completed.sentStock]);
  for (const { arguments: [url, options] } of request.mock.calls) {
    assert.equal(url, "/api/orders/receipt-1");
    assert.equal(options.method ?? "GET", "GET");
  }
});

test("closing a receipt ignores a late response", async t => {
  const events: string[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json(completed));
  const stop = watchOrderDelivery(orderId, {}, stock => events.push(stock), () => events.push("unavailable"));
  stop();
  await setImmediate();
  assert.deepEqual(events, []);
});

test("a response for a different order cannot populate the receipt", async t => {
  const events: string[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json(completed));
  t.after(watchOrderDelivery("receipt-2", {}, stock => events.push(stock), () => events.push("unavailable")));
  await setImmediate();
  assert.deepEqual(events, ["unavailable"]);
});
