import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCreditSetup } from "@shared/credit-access";
import { creditGatewayPath, isMiraiSubCode, MIRAI_SUB_CODE_PATTERN, normalizeCreditHistory, parseMiraiSubHistory } from "./miraisub";

const models = ["claude-opus-test", "claude-sonnet-test", "claude-haiku-test", "gpt-test-small", "gpt-test-medium"];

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
