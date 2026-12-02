import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCreditSetup } from "@shared/credit-access";
import { creditGatewayPath, isMiraiSubCode, MIRAI_SUB_CODE_PATTERN } from "./miraisub";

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
    assert.equal(setup.openAiBaseUrl, "https://buybit.cloud/v1");
    assert.equal(setup.anthropicBaseUrl, "https://buybit.cloud/anthropic");
    assert.match(setup.config, /https:\/\/buybit\.cloud\/anthropic/);
    assert.doesNotMatch(setup.config, /miraisub|miraiapi|credit\/v1|credit\/anthropic/i);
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
    assert.equal(claudeConfig.provider.buybit_credit.options.baseURL, "https://buybit.cloud/anthropic/v1");
    assert.equal(gptConfig.provider.buybit_credit.options.baseURL, "https://buybit.cloud/v1");
    assert.match(claude.config, /buybit\.cloud\/anthropic\/v1/);
  });

  it("does not render an empty installation command for manual Roo/Cline setup", () => {
    const setup = buildCreditSetup({
      origin: "https://buybit.cloud", family: "gpt", app: "roo-code", apiKey: "sk-test-key",
      models, model: models[3], opus: models[0], sonnet: models[1], haiku: models[2],
    });
    assert.equal(setup.installer, false);
    assert.match(setup.config, /https:\/\/buybit\.cloud\/v1/);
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