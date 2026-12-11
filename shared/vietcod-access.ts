export function vietcodBaseUrls(origin: string) {
  const base = new URL(origin);
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("BuyBit gateway origin must use HTTP or HTTPS");
  const site = base.origin;
  return { openAi: `${site}/vietcod/v1`, anthropic: `${site}/vietcod/anthropic` };
}

export function buildVietcodClaudeCodeSettings(input: {
  baseUrl: string;
  apiKey: string;
  opus: string;
  sonnet: string;
  haiku: string;
}) {
  return JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: input.baseUrl,
      ANTHROPIC_AUTH_TOKEN: input.apiKey,
      API_TIMEOUT_MS: "3000000",
      ANTHROPIC_DEFAULT_OPUS_MODEL: input.opus,
      ANTHROPIC_DEFAULT_SONNET_MODEL: input.sonnet,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: input.haiku,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
    },
    model: "opus",
  }, null, 2);
}

export function buildVietcodClaudeDesktopConfig(baseUrl: string, apiKey: string) {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid Claude Desktop gateway URL");
  }
  return JSON.stringify({
    inference: {
      provider: "gateway",
      baseUrl: url.toString().replace(/\/$/, ""),
      credential: { kind: "static", apiKey: apiKey.trim() || "sk-YOUR_KEY" },
    },
    hasCompletedOnboarding: true,
    models: { discoveryEnabled: true },
  }, null, 2);
}
