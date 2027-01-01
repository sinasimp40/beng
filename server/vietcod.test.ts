import assert from "node:assert/strict";
import { describe, it } from "node:test";

// These tests cover pure helpers only; a placeholder connection string is
// needed because the production module also imports the application storage.
process.env.DATABASE_URL ||= "postgres://test:test@127.0.0.1:5432/test";
const { buildVietcodOrderPayload, checkVietcodKey, deriveVietcodSetupProfile, isVietcodOrderDeliverable, newVietcodIdempotencyKey, normalizeVietcodCatalog, normalizeVietcodDescription, normalizeVietcodOrder, normalizeVietcodUsage, parseVietcodSetupProfile, safeVietcodPath, vietcodDefaultPrice, vietcodDeliveryText, vietcodPackageStock, vietcodProductDescription } = await import("./vietcod");
const { buildUnlimitedClaudeCodeSettings, buildUnlimitedClaudeDesktopConfig, buildUnlimitedSetup, unlimitedBaseUrls, unlimitedSetupApps } = await import("../shared/unlimited-access");
const { publicMediaResponse } = await import("./media-gateway");
const { publicText } = await import("./public-data");

describe("VietCod catalog and order helpers", () => {
  it("rewrites structured media polling URLs to the public gateway", () => {
    const result = publicMediaResponse({
      id: "vid_test_123",
      poll_url: "https://router.vietcod.com/v1/videos/vid_test_123?wait=1",
      nested: { image_url: "https://router.vietcod.com/v1/images/img_test_123" },
      signed_download: "https://cdn.example.test/video/signed-token",
      message: "The returned path should remain in text.",
    }, "https://buybit.cloud");
    assert.equal((result as any).poll_url, "https://buybit.cloud/v1/videos/vid_test_123?wait=1");
    assert.equal((result as any).nested.image_url, "https://buybit.cloud/v1/images/img_test_123");
    assert.equal((result as any).signed_download, "https://cdn.example.test/video/signed-token");
    assert.equal((result as any).message, "The returned path should remain in text.");
  });
  it("cleans provider brands and endpoints from public product and order text", () => {
    assert.equal(
      publicText("Connect to https://router.vietcod.com/v1 using Mirai API or VietCode."),
      "Connect to the BuyBit API gateway using BuyBit or BuyBit.",
    );
    assert.equal(publicText("MiraiSub plan"), "BuyBit plan");
  });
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

  it("converts catalog HTML descriptions into readable text without styles or markup", () => {
    const html = '<div style="display:flex"><div><strong>GPT (2 models)</strong><div><code>codex-6</code><span>514 VND / 1M</span></div><div><code>codex-6</code><span>914 VND / 1M</span></div></div></div>';
    const description = normalizeVietcodDescription(html);
    assert.match(description, /GPT \(2 models\)/);
    assert.match(description, /codex-6 514 VND \/ 1M/);
    assert.match(description, /codex-6 914 VND \/ 1M/);
    assert.doesNotMatch(description, /<div|style=/i);
    assert.equal(normalizeVietcodDescription("Unlimited &amp; ready&#x20;to use"), "Unlimited & ready to use");
  });

  it("rewrites upstream gateway URLs in product descriptions to BuyBit wording", () => {
    const description = normalizeVietcodDescription(
      "Access models via https://router.vietcod.com/v1 with unlimited tokens, including https://api.vietcod.com/setup-claude."
    );
    assert.match(description, /the BuyBit API gateway with unlimited tokens/);
    assert.doesNotMatch(description, /vietcod\.com/i);
  });

  it("uses normalized catalog descriptions in new product details", () => {
    const [pkg] = normalizeVietcodCatalog({ products: [{
      product_id: "catalog-item",
      product_name_en: "Readable product",
      description_en: "<div>Readable details</div>",
      packages: [{ package_id: "one-day", package_name_en: "1 Day", price_usd: 1, duration_days: 1, models: ["model-one"] }],
    }] });
    const description = vietcodProductDescription(pkg);
    assert.match(description, /^Readable details/);
    assert.match(description, /Included models: model-one/);
    assert.doesNotMatch(description, /<div|<b>/i);
  });

  it("creates only validated package order payloads", () => {
    assert.deepEqual(buildVietcodOrderPayload("product::package", 1, "ORDER-123"), {
      product_id: "product", package_id: "package", quantity: 1, external_ref: "ORDER-123",
    });
    assert.throws(() => buildVietcodOrderPayload("product::package", 0, "ORDER-123"), /quantity/i);
    assert.throws(() => buildVietcodOrderPayload("product", 1, " "), /reference/i);
  });

  it("accepts a provisioned key when the provider returns a nonstandard success status", () => {
    const order = normalizeVietcodOrder({
      status: "processing-complete",
      order_no: "VC-123",
      credentials: { api_key: "sk-provider-key" },
    });
    assert.equal(order.credentials?.apiKey, "sk-provider-key");
    assert.equal(isVietcodOrderDeliverable(order), true);
  });

  it("keeps order metadata and credentials when VietCod returns sibling response envelopes", () => {
    const order = normalizeVietcodOrder({
      success: true,
      data: {
        order: { status: "fulfilled", order_no: "VC-NESTED-123" },
        credentials: { api_key: "sk-provider-nested-key" },
      },
    });

    assert.equal(order.status, "fulfilled");
    assert.equal(order.orderNo, "VC-NESTED-123");
    assert.equal(order.credentials?.apiKey, "sk-provider-nested-key");
    assert.equal(isVietcodOrderDeliverable(order), true);
  });

  it("derives a stable idempotency key from the provider external reference", () => {
    assert.equal(newVietcodIdempotencyKey("ORDER-123-item-456"), newVietcodIdempotencyKey("ORDER-123-item-456"));
    assert.notEqual(newVietcodIdempotencyKey("ORDER-123-item-456"), newVietcodIdempotencyKey("ORDER-789-item-456"));
  });

  it("formats VietCod customer delivery as only the API key", () => {
    assert.equal(vietcodDeliveryText("  sk-provider-customer-key  "), "sk-provider-customer-key");
  });

  it("rejects explicit failed and sandbox orders even if they include a key", () => {
    const failed = normalizeVietcodOrder({ status: "payment_failed", credentials: { api_key: "sk-provider-key" } });
    const cancelled = normalizeVietcodOrder({ status: "cancelled", credentials: { api_key: "sk-provider-key" } });
    const sandbox = normalizeVietcodOrder({ status: "fulfilled", is_sandbox: true, credentials: { api_key: "sk-provider-key" } });
    assert.equal(isVietcodOrderDeliverable(failed), false);
    assert.equal(isVietcodOrderDeliverable(cancelled), false);
    assert.equal(isVietcodOrderDeliverable(sandbox), false);
    assert.equal(isVietcodOrderDeliverable({ ...sandbox, isSandbox: false, credentials: undefined }), false);
  });

  it("does not deliver a provider key unless the provider reports a recognized success state", () => {
    for (const status of ["pending", "processing", "created", "queued", "awaiting_payment", "unknown", "not-completed"]) {
      const order = normalizeVietcodOrder({ status, credentials: { api_key: "sk-provider-key" } });
      assert.equal(isVietcodOrderDeliverable(order), false, status);
    }
    for (const status of ["completed", "fulfilled", "success", "processing-complete", "processing complete", "issued"]) {
      const order = normalizeVietcodOrder({ status, credentials: { api_key: "sk-provider-key" } });
      assert.equal(isVietcodOrderDeliverable(order), true, status);
    }
  });

  it("maps the published usage dashboard response without returning request IPs or the full key", () => {
    const usage = normalizeVietcodUsage({
      planName: "Codex API", isActive: true, expiresAt: "2027-01-10T00:00:00.000Z", totalRequests: 12,
      customerModel: "Claude-Opus", allowedModels: ["Claude-Opus", "Claude-Sonnet"],
      quotaOverview: { totalQuota: 50_000_000, totalUsedTokens: 3_500_000, remainingTokens: 46_500_000 },
      recentRequests: [{ model: "Claude-Opus", promptTokens: 10, completionTokens: 5, timestamp: "2026-12-10T00:00:00.000Z", status: "success", ip: "192.0.2.1" }],
    }, "sk-test-redge0-secret");

    assert.equal(usage.provider, "unlimited");
    assert.equal(usage.state, "active");
    assert.equal(usage.plan, "Codex API");
    assert.equal(usage.quota_total, 50_000_000);
    assert.equal(usage.quota_remaining, 46_500_000);
    assert.deepEqual(usage.models, ["Claude-Opus", "Claude-Sonnet"]);
    assert.equal((usage.items as Record<string, unknown>[])[0].created_at, "2026-12-10T00:00:00.000Z");
    assert.equal("ip" in (usage.items as Record<string, unknown>[])[0], false);
    assert.equal(usage.key, "sk-test****cret");
  });

  it("preserves hidden history and lifetime totals for plans that suppress request rows", () => {
    const usage = normalizeVietcodUsage({
      isActive: true,
      totalRequests: 51,
      hideRequestsLog: true,
      quotaOverview: { totalQuota: 0, totalUsedTokens: 4608, remainingTokens: 0, isUnlimitedAll: true },
      recentRequests: [],
    }, "sk-test-hidden-log");

    assert.equal(usage.total_requests, 51);
    assert.equal(usage.requests_24h, undefined);
    assert.equal(usage.history_total_tokens, 4608);
    assert.equal(usage.unlimited, true);
    assert.equal(usage.hide_requests_log, true);
    assert.deepEqual(usage.items, []);
  });

  it("recognizes VietCod product keys that do not use the reseller-key segment", () => {
    const looksLikeVietcodKey = (apiKey: string) => /^sk-[A-Za-z0-9][A-Za-z0-9_-]{5,298}$/.test(apiKey.trim());
    assert.equal(looksLikeVietcodKey("sk-cef0946a13d9b842-v4iqm3-fcef5b8a"), true);
    assert.equal(looksLikeVietcodKey("sk-cef0946a13d9b842-dj9blg-24ea0537"), true);
    assert.equal(looksLikeVietcodKey("not-a-key"), false);
  });
  it("checks VietCod directly and accepts keys without a local BuyBit order", async () => {
    const originalFetch = globalThis.fetch;
    let requestedUrl = "";
    globalThis.fetch = async (input) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({ success: true, data: {
        planName: "DeepSeek API", isActive: true, allowedModels: ["deepseek-v4.1"],
        quotaOverview: { totalQuota: 1000, totalUsedTokens: 25, remainingTokens: 975 },
        recentRequests: [{ model: "deepseek-v4.1", promptTokens: 10, completionTokens: 15, status: "success" }],
      } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    try {
      const usage = await checkVietcodKey("sk-vietcod-test");
      assert.match(requestedUrl, /^https:\/\/usage\.vietcod\.com\/api\/usage\?key=/);
      assert.equal(usage.state, "active");
      assert.deepEqual(usage.models, ["deepseek-v4.1"]);
      assert.equal((usage.items as Record<string, unknown>[]).length, 1);
      assert.equal((usage.setup as Record<string, unknown>).protocol, "chat-completions");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it("rejects encoded traversal and retains ordinary API query strings", () => {
    assert.equal(safeVietcodPath("/responses?stream=true"), "/responses?stream=true");
    for (const path of ["//evil.test/path", "/../admin", "/%2e%2e/admin", "/a%2fb", "/a\\b"]) {
      assert.throws(() => safeVietcodPath(path), path);
    }
  });

  it("uses separate BuyBit OpenAI and Anthropic gateway paths", () => {
    assert.deepEqual(unlimitedBaseUrls("https://buybit.cloud/"), {
      openAi: "https://buybit.cloud/v1",
      anthropic: "https://buybit.cloud/anthropic",
    });
  });

  it("builds protocol-specific Quick Setup configs on generic BuyBit URLs", () => {
    assert.deepEqual(unlimitedSetupApps("messages"), ["claude-desktop", "claude-code", "opencode", "roo-code"]);
    assert.deepEqual(unlimitedSetupApps("responses"), ["codex", "api"]);
    assert.deepEqual(unlimitedSetupApps("chat-completions"), ["opencode", "roo-code", "api"]);
    assert.deepEqual(unlimitedSetupApps("videos"), ["api"]);

    const desktop = buildUnlimitedSetup({ origin: "https://buybit.cloud", protocol: "messages", endpoint: "/v1/messages", app: "claude-desktop", apiKey: "sk-test", models: ["Claude-Opus"], model: "Claude-Opus" });
    const desktopJson = JSON.parse(desktop.config);
    assert.equal(desktopJson.inference.baseUrl, "https://buybit.cloud/anthropic");
    assert.equal(desktopJson.hasCompletedOnboarding, true);
    assert.equal(desktopJson.models.discoveryEnabled, true);

    const claudeCli = buildUnlimitedSetup({ origin: "https://buybit.cloud", protocol: "messages", endpoint: "/v1/messages", app: "claude-code", apiKey: "sk-test", models: ["Claude-Opus"], model: "Claude-Opus" });
    assert.match(claudeCli.config, /https:\/\/buybit\.cloud\/anthropic/);
    assert.doesNotMatch(claudeCli.commands.powershell, /vietcod/i);

    const opencode = buildUnlimitedSetup({ origin: "https://buybit.cloud", protocol: "messages", app: "opencode", apiKey: "sk-test", models: ["Claude-Opus"], model: "Claude-Opus" });
    const openCodeJson = JSON.parse(opencode.config);
    assert.equal(openCodeJson.provider.buybit_credit.options.baseURL, "https://buybit.cloud/anthropic/v1");
    assert.equal(openCodeJson.model, "buybit_credit/Claude-Opus");

    const deepseek = buildUnlimitedSetup({ origin: "https://buybit.cloud", protocol: "chat-completions", endpoint: "/v1/chat/completions", app: "api", apiKey: "sk-test", models: ["deepseek-v4.1"], model: "deepseek-v4.1" });
    assert.match(deepseek.config, /https:\/\/buybit\.cloud\/v1\/chat\/completions/);
    assert.match(deepseek.config, /Model ID: deepseek-v4\.1/);
    assert.match(deepseek.config, /deepseek-v4\.1/);
    assert.doesNotMatch(deepseek.config, /vietcod/i);

    const video = buildUnlimitedSetup({ origin: "https://buybit.cloud", protocol: "videos", endpoint: "/v1/videos/generations", app: "api", apiKey: "sk-test", models: ["muse-video"], model: "muse-video" });
    assert.match(video.config, /https:\/\/buybit\.cloud\/v1\/videos\/generations/);
    assert.match(video.config, /Model ID: muse-video/);
    assert.doesNotMatch(video.config, /"messages"/);
  });
  it("keeps provider names and upstream domains out of customer setup fallback", () => {
    const result = buildUnlimitedSetup({ origin: "https://buybit.cloud", protocol: "unknown", app: "api", apiKey: "sk-test", models: [], model: "YOUR_MODEL" });
    assert.match(result.config, /Setup details unavailable/);
    assert.match(result.config, /contact support/);
    assert.doesNotMatch(result.config, /vietcod|miraiapi|miraisub|router\.vietcod|usage\.vietcod/i);
    assert.equal(result.path, "Setup details unavailable");
  });
  it("generates OS-specific Codex setup commands for the BuyBit gateway", () => {
    const setup = buildUnlimitedSetup({ origin: "https://buybit.cloud", protocol: "responses", endpoint: "/v1/responses", app: "codex", apiKey: "sk-test", models: ["codex-6"], model: "codex-6" });
    assert.equal(setup.installer, true);
    assert.match(setup.config, /https:\/\/buybit\.cloud\/v1/);
    assert.match(setup.config, /codex-6/);
    assert.match(setup.config, /name = "BuyBit API"/);
    for (const command of Object.values(setup.commands)) {
      assert.ok(command.length > 0);
      assert.match(command, /codex/i);
    }
    assert.doesNotMatch(setup.config, /router\.vietcod\.com|vietcod\.com\/setup-/i);
  });
  it("maps every sandbox-verified product to its purchased API protocol", () => {
    const fixtures = [
      ["vietcod-api-bear-pack", "chat-completions", "/v1/chat/completions"],
      ["cg-claude-opus-48", "messages", "/v1/messages"],
      ["cg-api-key-codex", "responses", "/v1/responses"],
      ["cg-api-key-video-muse", "videos", "/v1/videos/generations"],
      ["cg-api-key-image-studio", "images", "/v1/images/generations"],
      ["cg-api-key-deepseek", "chat-completions", "/v1/chat/completions"],
      ["hotro-api-gemini-flash-3-8", "chat-completions", "/v1/chat/completions"],
    ] as const;
    for (const [productId, protocol, endpoint] of fixtures) {
      const profile = deriveVietcodSetupProfile({ productId, models: productId === "cg-api-key-deepseek" ? ["deepseek-v4.1"] : [] });
      assert.equal(profile.protocol, protocol, productId);
      assert.equal(profile.endpoint, endpoint, productId);
      const restored = parseVietcodSetupProfile(JSON.stringify(profile));
      assert.equal(restored?.protocol, protocol, productId);
    }
    assert.deepEqual(deriveVietcodSetupProfile({ productId: "cg-api-key-deepseek", models: ["deepseek-v4.1"] }).models, ["deepseek-v4.1"]);
  });
  it("does not treat an all-model label as an available model", () => {
    const profile = deriveVietcodSetupProfile({ productId: "cg-api-key-deepseek", models: ["All models"] });
    assert.deepEqual(profile.models, ["deepseek-v4.1"]);
    const usage = normalizeVietcodUsage({ isActive: true, allowedModels: ["deepseek-v4.1", "deepseek-v4.2"] }, "sk-test", {
      productId: "cg-api-key-codex", models: [], protocol: "responses",
    });
    assert.deepEqual((usage.setup as { models: string[] }).models, ["deepseek-v4.1", "deepseek-v4.2"]);
  });
  it("generates Claude setup with key-specific models and discovery enabled for Desktop", () => {
    const settings = JSON.parse(buildUnlimitedClaudeCodeSettings({
      baseUrl: "https://buybit.cloud/anthropic", apiKey: "sk-vietcod-key",
      opus: "Claude-Opus", sonnet: "Claude-Sonnet", haiku: "Claude-Fable",
    }));
    assert.equal(settings.env.ANTHROPIC_BASE_URL, "https://buybit.cloud/anthropic");
    assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "Claude-Opus");
    assert.equal(settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "Claude-Sonnet");
    assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "Claude-Fable");

    const desktop = JSON.parse(buildUnlimitedClaudeDesktopConfig("https://buybit.cloud/anthropic", "sk-vietcod-key"));
    assert.equal(desktop.inference.baseUrl, "https://buybit.cloud/anthropic");
    assert.equal(desktop.inference.credential.apiKey, "sk-vietcod-key");
    assert.equal(desktop.models.discoveryEnabled, true);
  });
});
