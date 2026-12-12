import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCreditSetup, creditApps } from "@shared/credit-access";
import { buildClaudeDesktopConfig } from "@shared/claude-desktop";
import { checkAccessProviders } from "./access-key-detection";
import { creditGatewayPath, getMiraiSubCatalog, isMiraiSubCode, MIRAI_SUB_CODE_PATTERN, normalizeCreditHistory, parseMiraiSubHistory } from "./miraisub";
import { creditCatalogSchema } from "@shared/credit-access";

const models = ["claude-opus-test", "claude-sonnet-test", "claude-haiku-test", "gpt-test-small", "gpt-test-medium"];

it("preserves additional credit catalog fields and serves its last good response on outage", async t => {
  let now = Date.now();
  let calls = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls > 1) throw new Error("portal unavailable");
    return Response.json({
      plans: [{ id: "test-plan", family: "claude", usd: 5, days: 30, included_requests: 100 }],
      models: {
        claude: [{ id: "claude-test", input: 1, output: 2, context: 1000, cache_write_10m: 0.5 }],
        gpt: [],
      },
      defaults: {},
    });
  });
  const current = await getMiraiSubCatalog();
  assert.equal(current.models.claude[0].cache_write_10m, 0.5);
  assert.equal(current.plans[0].included_requests, 100);
  assert.equal(current.stale, false);
  now += 16_000;
  const fallback = await getMiraiSubCatalog();
  assert.equal(fallback.stale, true);
  assert.equal(fallback.models.claude[0].cache_write_10m, 0.5);
});

it("accepts extra upstream model and plan metadata instead of stripping it", () => {
  const parsed = creditCatalogSchema.parse({
    plans: [{ id: "test-plan", family: "gpt", usd: 5, days: 7, note: "plan detail" }],
    models: { claude: [], gpt: [{ id: "gpt-test", input: 1, output: 2, context: 1000, reasoning: true }] },
  });
  assert.equal(parsed.plans[0].note, "plan detail");
  assert.equal(parsed.models.gpt[0].reasoning, true);
});

describe("MS access-code detection", () => {
  it("accepts the documented MS redemption format", () => {
    assert.equal(isMiraiSubCode("MS-6MGL-2LF3-PLH9"), true);
    assert.equal(MIRAI_SUB_CODE_PATTERN.test("ms-384f-v3ka-jebg"), true);
  });

  it("does not route existing or malformed codes to the MS service", () => {
    assert.equal(isMiraiSubCode("MR-9D87DC6B35A6168691F06230C0EC189807729686C85138F1"), false);
    assert.equal(isMiraiSubCode("MS-1234-ABCD"), false);
    assert.equal(isMiraiSubCode("MS-1234-ABCD-%%%%"), false);
  });
});

describe("BuyBit credit setup generation", () => {
  it("uses only public gateway routes that the application serves", () => {
    const setup = buildCreditSetup({
      origin: "https://buybit.cloud", family: "claude", app: "claude-code", apiKey: "sk-test-key",
      models, model: models[0], opus: models[0], sonnet: models[1], haiku: models[2],
    });
    assert.equal(setup.openAiBaseUrl, "https://buybit.cloud/credit/v1");
    assert.equal(setup.anthropicBaseUrl, "https://buybit.cloud/credit/anthropic");
    assert.match(setup.config, /https:\/\/buybit\.cloud\/credit\/anthropic/);
    assert.doesNotMatch(setup.config, /miraisub|miraiapi/i);
  });

  it("generates the correct application-specific gateway base URLs", () => {
    const claude = buildCreditSetup({
      origin: "https://buybit.cloud", family: "claude", app: "opencode", apiKey: "sk-test-key",
      models, model: models[1], opus: models[0], sonnet: models[1], haiku: models[2],
    });
    const gpt = buildCreditSetup({
      origin: "https://buybit.cloud", family: "gpt", app: "opencode", apiKey: "sk-test-key",
      models, model: models[3], opus: models[0], sonnet: models[1], haiku: models[2],
    });
    const claudeConfig = JSON.parse(claude.config);
    const gptConfig = JSON.parse(gpt.config);
    assert.equal(claudeConfig.provider.buybit_credit.name, "BuyBit Credit API");
    assert.equal(gptConfig.provider.buybit_credit.name, "BuyBit Credit API");
    assert.equal(claudeConfig.provider.buybit_credit.options.baseURL, "https://buybit.cloud/credit/anthropic/v1");
    assert.equal(gptConfig.provider.buybit_credit.options.baseURL, "https://buybit.cloud/credit/v1");
    assert.match(claude.config, /buybit\.cloud\/credit\/anthropic\/v1/);
  });

  it("does not render an empty installation command for manual Roo/Cline setup", () => {
    const setup = buildCreditSetup({
      origin: "https://buybit.cloud", family: "gpt", app: "roo-code", apiKey: "sk-test-key",
      models, model: models[3], opus: models[0], sonnet: models[1], haiku: models[2],
    });
    assert.equal(setup.installer, false);
    assert.match(setup.config, /https:\/\/buybit\.cloud\/credit\/v1/);
    assert.doesNotMatch(setup.commands.powershell, /npm(?:\.cmd)? install -g\s*$/m);
    assert.doesNotMatch(setup.commands.bash, /npm install -g\s*$/m);
  });
});

describe("Credit gateway path validation", () => {
  it("builds the expected OpenAI and Anthropic upstream paths", () => {
    assert.equal(creditGatewayPath("/responses"), "https://api.miraisub.tech/v1/responses");
    assert.equal(creditGatewayPath("/v1/messages", true), "https://api.miraisub.tech/v1/messages");
  });

  it("rejects traversal and malformed paths", () => {
    assert.throws(() => creditGatewayPath("/../admin"));
    assert.throws(() => creditGatewayPath("//evil.example"));
    assert.throws(() => creditGatewayPath("/%2e%2e/admin"));
  });
});

describe("Credit request history normalization", () => {
  it("preserves completed and failed requests when upstream timing values are null", () => {
    const history = parseMiraiSubHistory({
      items: [{
        created_at: "2026-12-03T01:02:03Z", model: "claude-sonnet-test", kind: "err", status_code: 502,
        input_tokens: null, output_tokens: null, cache_creation_tokens: null, cache_read_tokens: null, cost: null, duration_ms: null, endpoint: null,
      }, {
        created_at: 1796259723, model: "claude-opus-test", kind: "ok", status_code: 200,
        input_tokens: 12, output_tokens: 34, cache_creation_tokens: 5, cache_read_tokens: 6, cost: 0.0012, duration_ms: 20, endpoint: "/v1/messages",
      }],
    });
    assert.equal(history.items.length, 2);
    assert.deepEqual(normalizeCreditHistory(history.items[0]), {
      created_at: "2026-12-03T01:02:03Z", model: "claude-sonnet-test", status: "error", error_code: "502",
      prompt_tokens: undefined, completion_tokens: undefined, cache_write_tokens: undefined, cache_read_tokens: undefined, total_tokens: 0, cost_usd: undefined, endpoint: undefined, duration_ms: undefined,
    });
    assert.equal(normalizeCreditHistory(history.items[1]).total_tokens, 57);
    const nested = parseMiraiSubHistory({
      data: { items: [{ created_at: "2026-12-03T02:00:00Z", model: "claude-sonnet-test", status_code: 201, input_tokens: 8, output_tokens: 13 }] },
    });
    assert.equal(nested.items.length, 1);
    assert.equal(normalizeCreditHistory(nested.items[0]).status, "success");
    assert.equal(normalizeCreditHistory(nested.items[0]).total_tokens, 21);
  });
});


describe("Claude gateway import", () => {
  for (const baseUrl of ["https://buybit.cloud/anthropic", "https://buybit.cloud/credit/anthropic"]) {
    it(`matches the requested import format for ${new URL(baseUrl).pathname}`, () => {
      assert.deepEqual(JSON.parse(buildClaudeDesktopConfig(baseUrl, "  sk-test-key  ")), {
        inference: { provider: "gateway", baseUrl, credential: { kind: "static", apiKey: "sk-test-key" } },
        hasCompletedOnboarding: true,
        models: { discoveryEnabled: true },
      });
    });
  }

  it("uses the token endpoint on a changed site domain", () => {
    const config = JSON.parse(buildClaudeDesktopConfig("https://new-domain.example/anthropic/", "sk-test-key"));
    assert.equal(config.inference.baseUrl, "https://new-domain.example/anthropic");
    assert.equal(config.models.discoveryEnabled, true);
    assert.equal(config.hasCompletedOnboarding, true);
    assert.equal(config.env, undefined);
  });

  it("exports import JSON for both Claude application choices on credit access", () => {
    for (const origin of ["https://buybit.cloud", "https://new-domain.example"]) {
      for (const app of ["claude-desktop", "claude-code"] as const) {
        const setup = buildCreditSetup({ origin, family: "claude", app, apiKey: "sk-test-key", models, model: models[0], opus: models[0], sonnet: models[1], haiku: models[2] });
        assert.deepEqual(JSON.parse(setup.config), {
          inference: { provider: "gateway", baseUrl: `${origin}/credit/anthropic`, credential: { kind: "static", apiKey: "sk-test-key" } },
          hasCompletedOnboarding: true,
          models: { discoveryEnabled: true },
        });
        assert.equal(setup.downloadFilename, "buybit-claude-desktop.json");
        assert.match(setup.path, /Import configuration/);
        assert.equal(setup.installer, app === "claude-code");
      }
    }
  });

  it("keeps valid CLI settings in the PowerShell, bash, and CMD installers", () => {
    const setup = buildCreditSetup({ origin: "https://buybit.cloud", family: "claude", app: "claude-code", apiKey: "sk-test-key", models, model: models[0], opus: models[0], sonnet: models[1], haiku: models[2] });
    const decode = (value: string) => JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    const powershellFiles = [...setup.commands.powershell.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)].map(match => decode(match[1]));
    const bashFiles = [...setup.commands.bash.matchAll(/"\$f" '([A-Za-z0-9+/=]+)'/g)].map(match => decode(match[1]));
    const cmdPlanMatch = setup.commands.cmd.match(/for\(const f of JSON\.parse\(Buffer\.from\('([A-Za-z0-9+/=]+)'/);
    assert.ok(cmdPlanMatch, "CMD installer must include its file plan");
    const cmdPlan = decode(cmdPlanMatch[1]) as { dir: string; file: string; content: string }[];
    assert.deepEqual(cmdPlan.map(file => [file.dir, file.file]), [[".claude", "settings.json"], ["", ".claude.json"]]);
    const cmdFiles = cmdPlan.map(file => JSON.parse(file.content));
    for (const files of [powershellFiles, bashFiles, cmdFiles]) {
      assert.equal(files.length, 2);
      assert.equal(files[0].env.ANTHROPIC_BASE_URL, "https://buybit.cloud/credit/anthropic");
      assert.equal(files[0].env.ANTHROPIC_AUTH_TOKEN, "sk-test-key");
      assert.equal(files[0].env.ANTHROPIC_DEFAULT_OPUS_MODEL, models[0]);
      assert.equal(files[0].env.ANTHROPIC_DEFAULT_SONNET_MODEL, models[1]);
      assert.equal(files[0].env.ANTHROPIC_DEFAULT_HAIKU_MODEL, models[2]);
      assert.equal(files[0].inference, undefined);
      assert.deepEqual(files[1], { hasCompletedOnboarding: true });
    }
  });

  it("defaults Claude credit access to the import option and excludes GPT plans", () => {
    assert.equal(creditApps("claude")[0], "claude-desktop");
    for (const app of ["claude-desktop", "claude-code"] as const) {
      assert.equal(creditApps("gpt").includes(app), false);
      assert.throws(() => buildCreditSetup({ origin: "https://buybit.cloud", family: "gpt", app, apiKey: "sk-test-key", models, model: models[0], opus: models[0], sonnet: models[1], haiku: models[2] }));
    }
  });
});

describe("automatic API key provider detection", () => {
  it("uses the credit check only if a primary key is not recognized", async () => {
    let creditChecks = 0;
    const result = await checkAccessProviders({
      primary: async () => { throw Object.assign(new Error("invalid"), { status: 400 }); },
      sub: async () => { creditChecks++; return { family: "claude" }; },
    });
    assert.equal(result.provider, "sub");
    assert.equal(creditChecks, 1);
  });

  it("keeps token quota checks on their own provider", async () => {
    let creditChecks = 0;
    const result = await checkAccessProviders({
      primary: async () => ({ quota_total: 1000, quota_remaining: 500 }),
      sub: async () => { creditChecks++; return { family: "claude" }; },
    });
    assert.equal(result.provider, "primary");
    assert.equal(creditChecks, 0);
  });

  it("can verify a credit key when the token service is unreachable", async () => {
    const result = await checkAccessProviders({
      primary: async () => { throw new Error("network unavailable"); },
      sub: async () => ({ family: "gpt" }),
    });
    assert.equal(result.provider, "sub");
  });

  it("preserves service errors if neither provider can verify the key", async () => {
    const unavailable = Object.assign(new Error("temporarily unavailable"), { status: 502 });
    await assert.rejects(() => checkAccessProviders({
      primary: async () => { throw unavailable; },
      sub: async () => { throw Object.assign(new Error("invalid key"), { status: 400 }); },
    }), error => error === unavailable);
  });

  it("checks VietCod only after Mirai providers reject a shared sk-prefixed key", async () => {
    const called: string[] = [];
    const result = await checkAccessProviders({
      primary: async () => { called.push("miraiapi"); throw Object.assign(new Error("invalid"), { status: 400 }); },
      sub: async () => { called.push("miraisub"); throw Object.assign(new Error("invalid"), { status: 400 }); },
      vietcod: async () => { called.push("vietcod"); return { provider: "vietcod" }; },
    });
    assert.deepEqual(called, ["miraiapi", "miraisub", "vietcod"]);
    assert.equal(result.provider, "vietcod");
  });

  it("honors explicit providers for older clients", async () => {
    const result = await checkAccessProviders({
      primary: async () => { throw new Error("Must not call primary"); },
      sub: async () => ({ family: "claude" }),
    }, "sub");
    assert.equal(result.provider, "sub");
  });
});
