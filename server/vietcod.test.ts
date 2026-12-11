import assert from "node:assert/strict";
import { describe, it } from "node:test";

// These tests cover pure helpers only; a placeholder connection string is
// needed because the production module also imports the application storage.
process.env.DATABASE_URL ||= "postgres://test:test@127.0.0.1:5432/test";
const { buildVietcodOrderPayload, normalizeVietcodCatalog, normalizeVietcodUsage, safeVietcodPath, vietcodDefaultPrice, vietcodPackageStock } = await import("./vietcod");
const { buildVietcodClaudeCodeSettings, buildVietcodClaudeDesktopConfig, vietcodBaseUrls } = await import("../shared/vietcod-access");

describe("VietCod catalog and order helpers", () => {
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

  it("maps the published usage dashboard response without returning request IPs or the full key", () => {
    const usage = normalizeVietcodUsage({
      planName: "Codex API", isActive: true, expiresAt: "2027-01-10T00:00:00.000Z", totalRequests: 12,
      customerModel: "Claude-Opus", allowedModels: ["Claude-Opus", "Claude-Sonnet"],
      quotaOverview: { totalQuota: 50_000_000, totalUsedTokens: 3_500_000, remainingTokens: 46_500_000 },
      recentRequests: [{ model: "Claude-Opus", promptTokens: 10, completionTokens: 5, timestamp: "2026-12-10T00:00:00.000Z", status: "success", ip: "192.0.2.1" }],
    }, "sk-test-redge0-secret");

    assert.equal(usage.provider, "vietcod");
    assert.equal(usage.state, "active");
    assert.equal(usage.plan, "Codex API");
    assert.equal(usage.quota_total, 50_000_000);
    assert.equal(usage.quota_remaining, 46_500_000);
    assert.deepEqual(usage.models, ["Claude-Opus", "Claude-Sonnet"]);
    assert.equal((usage.items as Record<string, unknown>[])[0].created_at, "2026-12-10T00:00:00.000Z");
    assert.equal("ip" in (usage.items as Record<string, unknown>[])[0], false);
    assert.equal(usage.key, "sk-test****cret");
  });

  it("rejects encoded traversal and retains ordinary API query strings", () => {
    assert.equal(safeVietcodPath("/responses?stream=true"), "/responses?stream=true");
    for (const path of ["//evil.test/path", "/../admin", "/%2e%2e/admin", "/a%2fb", "/a\\b"]) {
      assert.throws(() => safeVietcodPath(path), path);
    }
  });

  it("uses separate BuyBit OpenAI and Anthropic gateway paths", () => {
    assert.deepEqual(vietcodBaseUrls("https://buybit.cloud/"), {
      openAi: "https://buybit.cloud/vietcod/v1",
      anthropic: "https://buybit.cloud/vietcod/anthropic",
    });
  });

  it("generates Claude setup with key-specific models and discovery enabled for Desktop", () => {
    const settings = JSON.parse(buildVietcodClaudeCodeSettings({
      baseUrl: "https://buybit.cloud/vietcod/anthropic", apiKey: "sk-vietcod-key",
      opus: "Claude-Opus", sonnet: "Claude-Sonnet", haiku: "Claude-Fable",
    }));
    assert.equal(settings.env.ANTHROPIC_BASE_URL, "https://buybit.cloud/vietcod/anthropic");
    assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "Claude-Opus");
    assert.equal(settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "Claude-Sonnet");
    assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "Claude-Fable");

    const desktop = JSON.parse(buildVietcodClaudeDesktopConfig("https://buybit.cloud/vietcod/anthropic", "sk-vietcod-key"));
    assert.equal(desktop.inference.baseUrl, "https://buybit.cloud/vietcod/anthropic");
    assert.equal(desktop.inference.credential.apiKey, "sk-vietcod-key");
    assert.equal(desktop.models.discoveryEnabled, true);
  });
});
