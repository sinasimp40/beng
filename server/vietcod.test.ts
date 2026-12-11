import assert from "node:assert/strict";
import { describe, it } from "node:test";

// These tests cover pure helpers only; a placeholder connection string is
// needed because the production module also imports the application storage.
process.env.DATABASE_URL ||= "postgres://test:test@127.0.0.1:5432/test";
const { buildVietcodOrderPayload, normalizeVietcodCatalog, safeVietcodPath, vietcodDefaultPrice, vietcodPackageStock } = await import("./vietcod");

describe("additional reseller catalog and order helpers", () => {
  it("normalizes nested packages and preserves models, duration, and upstream availability", () => {
    const packages = normalizeVietcodCatalog({ products: [{
      product_id: "cg-api-key-codex", product_name_en: "Codex API", product_type: "Codex",
      description_en: "Unlimited-token gateway", in_stock: true,
      packages: [{ package_id: "gpt-6-luna-1d", package_name_en: "1 Day", price_usd: 2.3, duration_days: 1, models: ["codex-6"] }],
    }] });

    assert.equal(packages.length, 1);
    assert.equal(packages[0].code, "cg-api-key-codex::gpt-6-luna-1d");
    assert.equal(packages[0].name, "Codex API · 1 Day");
    assert.deepEqual(packages[0].models, ["codex-6"]);
    assert.equal(packages[0].durationSeconds, 86400);
    assert.equal(vietcodPackageStock(120000, packages[0]), 2);
    assert.equal(vietcodDefaultPrice(packages[0]), 2.3);
  });

  it("creates only validated package order payloads", () => {
    assert.deepEqual(buildVietcodOrderPayload("product::package", 1, "ORDER-123"), {
      product_id: "product", package_id: "package", quantity: 1, external_ref: "ORDER-123",
    });
    assert.throws(() => buildVietcodOrderPayload("product::package", 0, "ORDER-123"), /quantity/i);
    assert.throws(() => buildVietcodOrderPayload("product", 1, " "), /reference/i);
  });

  it("rejects encoded traversal and retains ordinary API query strings", () => {
    assert.equal(safeVietcodPath("/responses?stream=true"), "/responses?stream=true");
    for (const path of ["//evil.test/path", "/../admin", "/%2e%2e/admin", "/a%2fb", "/a\\b"]) {
      assert.throws(() => safeVietcodPath(path), path);
    }
  });
});
