import assert from "node:assert/strict";
import { describe, it } from "node:test";
// The pure helper tests do not use the database, but the module also wires
// storage at import time. Set a non-connecting placeholder URL for that setup.
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:1/test";
const { getMiraiModelCatalog, miraiCodes, miraiPackageStock, providerDefaultPrice, providerProductName, providerStock, isMiraiProduct, publicMiraiPackageMetadata } = await import("./mirai");

it("keeps the last successful token catalog and its newly added fields during an outage", async t => {
  let now = Date.now();
  let calls = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 2) return Response.json({ success: true, data: { models: [{ model: "broken-model", ratio: "not-a-number" }] } });
    if (calls > 2) throw new Error("provider unavailable");
    return Response.json({ success: true, data: {
      models: [{ model: "model-test", ratio: 3, active: true, release_note: "new field" }],
      packages: [{ code: "pkg-test", name: "Test", custom_quantity: true, min_quantity: 25 }],
    } });
  });
  const current = await getMiraiModelCatalog();
  assert.equal(current.models[0].release_note, "new field");
  assert.equal(current.packages?.[0].min_quantity, 25);
  assert.equal(current.stale, false);
  now += 16_000;
  const fallback = await getMiraiModelCatalog();
  assert.equal(fallback.stale, true);
  assert.equal(fallback.models[0].ratio, 3);
  assert.equal(fallback.models[0].release_note, "new field");
});

it("preserves public package details without exposing reseller prices or credentials", () => {
  const result = publicMiraiPackageMetadata({
    code: "pkg-test", name: "Test", quota_tokens: 1000, custom_quantity: true, min_quantity: 5,
    reseller_price_vnd: 25000, retail_price_vnd: 30000, api_key: "private", credentials: { password: "private" },
    settings: { supplier_cost: 10, allowed_models: ["model-a"] },
  });
  assert.deepEqual(result, {
    code: "pkg-test", name: "Test", quota_tokens: 1000, custom_quantity: true, min_quantity: 5,
    settings: { allowed_models: ["model-a"] },
  });
});

describe("Mirai reseller helpers", () => {
  it("uses the plural redeem_codes list in full", () => {
    assert.deepEqual(miraiCodes({ redeem_code: "MR-1", redeem_codes: ["MR-1", "MR-2"] }), ["MR-1", "MR-2"]);
  });

  it("falls back to the singular code for legacy responses", () => {
    assert.deepEqual(miraiCodes({ redeem_code: "MR-1" }), ["MR-1"]);
  });

  it("derives stock from balance and wholesale price", () => {
    assert.equal(providerStock(100000, 25000), 4);
    assert.equal(providerStock(-1, 25000), 0);
    assert.equal(providerStock(100000, 0), 0);
  });

  it("respects Mirai daily limits while preserving unlimited package stock", () => {
    assert.equal(providerStock(100000, 25000, { remainingToday: 2 }), 2);
    assert.equal(providerStock(100000, 25000, { remainingToday: 0 }), 0);
    assert.equal(providerStock(100000, 25000, { remainingToday: 0, unlimited: true }), 4);
    assert.equal(providerStock(100000, 25000, { active: false }), 0);
    assert.equal(miraiPackageStock(100000, { reseller_price_vnd: 25000, remaining_today: 1 }), 1);
  });

  it("uses the reseller cost for a safe imported default price", () => {
    assert.equal(providerDefaultPrice({ reseller_price_vnd: 72000, retail_price_vnd: 80000 } as any, 26000), 2.77);
    assert.equal(providerDefaultPrice({ reseller_price_vnd: 0 } as any, 26000), 0.01);
  });

  it("translates common imported Vietnamese package labels", () => {
    assert.equal(providerProductName({ name: "Trung Quốc 50M" }), "Chinese 50M");
  });

  it("only treats fully configured products as provider fulfilled", () => {
    assert.equal(isMiraiProduct({ fulfillmentProvider: "mirai", providerPackageCode: "FULL_100M" } as any), true);
    assert.equal(isMiraiProduct({ fulfillmentProvider: null, providerPackageCode: "FULL_100M" } as any), false);
  });
});
