import { buildCreditSetup, type CreditSetupApp, type CreditFamily } from "./credit-access";
export function unlimitedBaseUrls(origin: string) {
  const base = new URL(origin);
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("BuyBit gateway origin must use HTTP or HTTPS");
  const site = base.origin;
  return { openAi: `${site}/v1`, anthropic: `${site}/anthropic` };
}

export function buildUnlimitedClaudeCodeSettings(input: {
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

export function buildUnlimitedClaudeDesktopConfig(baseUrl: string, apiKey: string) {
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

export type UnlimitedSetupProtocol = "responses" | "messages" | "chat-completions" | "videos" | "images" | "unknown";
export type UnlimitedSetupApp = CreditSetupApp | "api";

export function unlimitedSetupApps(protocol: UnlimitedSetupProtocol): UnlimitedSetupApp[] {
  switch (protocol) {
    case "messages": return ["claude-desktop", "claude-code", "opencode", "roo-code"];
    case "responses": return ["codex", "api"];
    case "chat-completions": return ["opencode", "roo-code", "api"];
    case "videos": case "images": case "unknown": return ["api"];
  }
}

export function buildUnlimitedSetup(input: {
  origin: string; protocol: UnlimitedSetupProtocol; endpoint?: string; app: UnlimitedSetupApp;
  apiKey: string; models: string[]; model: string; opus?: string; sonnet?: string; haiku?: string;
}) {
  const urls = unlimitedBaseUrls(input.origin);
  const family: CreditFamily = input.protocol === "messages" ? "claude" : "gpt";
  if (input.app !== "api") {
    const app = input.app as CreditSetupApp;
    const generated = buildCreditSetup({
      ...input, family, app, gateway: { openAiBaseUrl: urls.openAi, anthropicBaseUrl: urls.anthropic },
      branding: "buybit",
      opus: input.opus || input.model, sonnet: input.sonnet || input.model, haiku: input.haiku || input.model,
    });
    return { ...generated, openAiBaseUrl: urls.openAi, anthropicBaseUrl: urls.anthropic };
  }
  const endpointPath = input.endpoint && /^\/v1\/(?:responses|messages|chat\/completions|videos\/generations|images\/generations)$/.test(input.endpoint)
    ? input.endpoint
    : input.protocol === "messages" ? "/v1/messages"
      : input.protocol === "responses" ? "/v1/responses"
        : input.protocol === "chat-completions" ? "/v1/chat/completions"
          : input.protocol === "videos" ? "/v1/videos/generations"
            : input.protocol === "images" ? "/v1/images/generations" : "/v1";
  const endpoint = input.protocol === "messages"
    ? `${urls.anthropic}${endpointPath.replace(/^\/v1/, "")}`
    : `${input.origin.replace(/\/$/, "")}${endpointPath}`;
  const auth = input.protocol === "messages" ? `x-api-key: ${input.apiKey}\nanthropic-version: 2023-06-01` : `Authorization: Bearer ${input.apiKey}`;
  if (input.protocol === "unknown") {
    const config = `Setup details unavailable\n\nWe couldn't match this API key to a completed purchase, so the product protocol and available model are unknown. Quick Setup won't guess. Use the key delivered with your order or contact support with your order number.`;
    return { config, path: "Setup details unavailable", after: "A completed purchase is required to generate an exact application configuration.", downloadFilename: undefined, installer: false, commands: { powershell: "", bash: "", cmd: "" }, openAiBaseUrl: urls.openAi, anthropicBaseUrl: urls.anthropic };
  }
  if (input.protocol === "videos" || input.protocol === "images") {
    const config = `Protocol: ${input.protocol}\nMethod: POST\nEndpoint: ${endpoint}\n${auth}\nContent-Type: application/json or multipart/form-data (as required by the endpoint)\nModel ID: ${input.model}\n\nAllowed models: ${input.models.join(", ")}\n\nUse the request fields documented for this endpoint; no chat request body is substituted.`;
    return { config, path: "API request / cURL", after: "Send a request using the media endpoint's documented payload.", downloadFilename: undefined, installer: false, commands: { powershell: "", bash: "", cmd: "" }, openAiBaseUrl: urls.openAi, anthropicBaseUrl: urls.anthropic };
  }
  const body = input.protocol === "messages"
    ? JSON.stringify({ model: input.model, max_tokens: 1024, messages: [{ role: "user", content: "Hello from BuyBit" }] }, null, 2)
    : input.protocol === "responses"
      ? JSON.stringify({ model: input.model, input: "Hello from BuyBit" }, null, 2)
      : JSON.stringify({ model: input.model, messages: [{ role: "user", content: "Hello from BuyBit" }] }, null, 2);
  const config = `Protocol: ${input.protocol}\nMethod: POST\nEndpoint: ${endpoint}\n${auth}\nContent-Type: application/json\nModel ID: ${input.model}\n\n${body}\n\nAllowed models: ${input.models.join(", ")}`;
  return { config, path: "API request / cURL", after: "Send this request through the BuyBit gateway.", downloadFilename: undefined, installer: false, commands: { powershell: "", bash: "", cmd: "" }, openAiBaseUrl: urls.openAi, anthropicBaseUrl: urls.anthropic };
}
