import { z } from "zod";
import { buildClaudeDesktopConfig } from "./claude-desktop";

export type AccessProvider = "primary" | "sub" | "unlimited";
export type CreditFamily = "claude" | "gpt";
export const creditFamilySchema = z.enum(["claude", "gpt"]);
export const creditModelSchema = z.object({
  id: z.string().min(1).max(160), input: z.number().nonnegative(), output: z.number().nonnegative(),
  cache_read: z.number().nonnegative().nullable().optional(), cache_write: z.number().nonnegative().nullable().optional(),
  cache_write_1h: z.number().nonnegative().nullable().optional(), context: z.number().nonnegative(),
  max_output: z.number().nonnegative().optional(),
  long: z.object({ above: z.number().nonnegative(), input: z.number().nonnegative(), output: z.number().nonnegative(), cache_read: z.number().nonnegative().nullable().optional() }).nullable().optional(),
}).passthrough();
export const creditCatalogPlanSchema = z.object({
  id: z.string(), family: creditFamilySchema, usd: z.number().nonnegative(), days: z.number().positive(), source: z.string().optional(),
}).passthrough();
export const creditCatalogSchema = z.object({
  plans: z.array(creditCatalogPlanSchema),
  models: z.object({ claude: z.array(creditModelSchema), gpt: z.array(creditModelSchema) }),
  defaults: z.object({ claude: z.record(z.string()).optional(), gpt: z.record(z.string()).optional() }).optional(),
  stale: z.boolean().optional(), fetched_at: z.string().optional(),
}).passthrough();
export type CreditCatalog = z.infer<typeof creditCatalogSchema>;
export type CreditModel = z.infer<typeof creditModelSchema>;

export function accessTimestamp(value?: string | number | null): number | null {
  if (value === undefined || value === null || value === "" || value === -1 || value === 0) return null;
  const numeric = typeof value === "number" || /^\d+(?:\.\d+)?$/.test(String(value));
  const time = numeric ? Number(value) * (Number(value) < 1e12 ? 1000 : 1) : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
}

export type CreditSetupApp = "claude-code" | "claude-desktop" | "codex" | "opencode" | "roo-code";
export const creditApps = (family: CreditFamily): CreditSetupApp[] => family === "claude" ? ["claude-desktop", "claude-code", "opencode", "roo-code"] : ["codex", "opencode", "roo-code"];
export type CreditSetupInput = { origin: string; family: CreditFamily; app: CreditSetupApp; apiKey: string; models: string[]; model: string; opus: string; sonnet: string; haiku: string; gateway?: { openAiBaseUrl: string; anthropicBaseUrl: string }; branding?: "buybit" | "buybit-credit" };
type SetupFile = { dir: string; file: string; content: string; ifMissing?: boolean };

const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const shQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
// Values are encoded into the command rather than interpolated as shell syntax.
// All setup files are authored locally; upstream scripts are never executed.
export function buildCreditSetup(input: CreditSetupInput) {
  const origin = new URL(input.origin).origin;
  if (!/^https?:$/.test(new URL(origin).protocol)) throw new Error("Invalid public origin");
  if (!creditApps(input.family).includes(input.app)) throw new Error("This application is not supported by this plan");
  const models = input.models.filter(model => /^[a-z0-9][a-z0-9._:-]{0,159}$/i.test(model));
  const choose = (value: string) => models.includes(value) ? value : models[0] || "YOUR_MODEL";
  const model = choose(input.model), opus = choose(input.opus), sonnet = choose(input.sonnet), haiku = choose(input.haiku);
  const apiKey = input.apiKey.trim() || "sk-YOUR_KEY";
  const providerId = "buybit_credit";
  const providerName = input.branding === "buybit" ? "BuyBit API" : "BuyBit Credit API";
  const openAiBaseUrl = input.gateway?.openAiBaseUrl || `${origin}/credit/v1`, anthropicBaseUrl = input.gateway?.anthropicBaseUrl || `${origin}/credit/anthropic`;
  const claudeImport = input.app === "claude-code" || input.app === "claude-desktop";
  let pkg = "", files: SetupFile[] = [], config = "", after = "";
  if (input.app === "claude-code") {
    pkg = "@anthropic-ai/claude-code";
    // The public JSON is a Desktop import; the CLI installer writes its own settings.
    config = buildClaudeDesktopConfig(anthropicBaseUrl, apiKey);
    const cliSettings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: anthropicBaseUrl, ANTHROPIC_AUTH_TOKEN: apiKey, API_TIMEOUT_MS: "3000000", ANTHROPIC_DEFAULT_OPUS_MODEL: opus, ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet, ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1" }, model: "opus" }, null, 2);
    files = [{ dir: ".claude", file: "settings.json", content: cliSettings }, { dir: "", file: ".claude.json", content: '{"hasCompletedOnboarding":true}', ifMissing: true }];
    after = "Open a new terminal and run claude.";
  } else if (input.app === "claude-desktop") {
    config = buildClaudeDesktopConfig(anthropicBaseUrl, apiKey);
    after = "In Claude Desktop, open Configure third-party inference, choose Import configuration, select this JSON file, then test the connection and apply your changes.";
  } else if (input.app === "codex") {
    pkg = "@openai/codex";
    config = `model = ${JSON.stringify(model)}\nmodel_provider = "${providerId}"\n\n[model_providers.${providerId}]\nname = "${providerName}"\nbase_url = ${JSON.stringify(openAiBaseUrl)}\nwire_api = "responses"\nexperimental_bearer_token = ${JSON.stringify(apiKey)}\n\n[features]\napps = false\n`;
    files = [{ dir: ".codex", file: "config.toml", content: config }];
    after = "Open a new terminal and run codex.";
  } else if (input.app === "opencode") {
    pkg = "opencode-ai";
    config = JSON.stringify({ $schema: "https://opencode.ai/config.json", provider: { [providerId]: { npm: input.family === "claude" ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible", name: providerName, options: { baseURL: input.family === "claude" ? `${anthropicBaseUrl}/v1` : openAiBaseUrl, apiKey }, models: Object.fromEntries(models.map(id => [id, { name: id }])) } }, model: `${providerId}/${model}` }, null, 2);
    files = [{ dir: ".config/opencode", file: "opencode.json", content: config }];
    after = "Open a new terminal and run opencode.";
  } else {
    config = input.family === "claude" ? `API Provider: Anthropic\nUse custom base URL: ${anthropicBaseUrl}\nAPI Key: ${apiKey}\nModel: ${model}` : `API Provider: OpenAI Compatible\nBase URL: ${openAiBaseUrl}\nAPI Key: ${apiKey}\nModel ID: ${model}`;
    after = "In Roo Code / Cline settings, enter these values and select the model.";
  }
  // Roo Code / Cline is manual configuration only. Do not render an invalid
  // empty npm install command for it.
  const ps = ["$ErrorActionPreference='Stop'"];
  const sh = ["set -eu", "umask 077"];
  const win: string[] = [];
  if (pkg) {
    // Claude Code requires its published postinstall script. Allow only that
    // package's script rather than enabling scripts globally.
    const allowInstallScript = input.app === "claude-code" ? "--allow-scripts=@anthropic-ai/claude-code " : "";
    ps.push(`npm.cmd install -g ${allowInstallScript}${pkg}`, "if ($LASTEXITCODE -ne 0) { throw 'Application installation failed' }");
    sh.push(`npm install -g ${allowInstallScript}${pkg}`);
    win.push(`call npm install -g ${allowInstallScript}${pkg}`, "if errorlevel 1 exit /b 1");
  }
  // CMD delegates writing to Node with a base64 JSON plan. This avoids CMD
  // percent expansion, PowerShell here-string injection, and quoting secrets.
  for (const file of files) {
    const rel = [file.dir, file.file].filter(Boolean).join("/");
    const encoded = encodeUtf8Base64(file.content);
    ps.push(`$f=Join-Path $HOME ${psQuote(rel)}`, "[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($f)) | Out-Null");
    const write = `[IO.File]::WriteAllBytes($f,[Convert]::FromBase64String('${encoded}'))`;
    ps.push(file.ifMissing ? `if (!(Test-Path -LiteralPath $f)) { ${write} }` : `if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f -Destination ($f+'.bak') -Force }; ${write}`);
    sh.push(`f="$HOME/"${shQuote(rel)}`, 'mkdir -p "$(dirname "$f")"');
    const shWrite = `node -e 'require("fs").writeFileSync(process.argv[1],Buffer.from(process.argv[2],"base64"),{mode:384})' "$f" '${encoded}'`;
    sh.push(file.ifMissing ? `if [ ! -f "$f" ]; then ${shWrite}; fi` : `[ ! -f "$f" ] || cp "$f" "$f.bak"\n${shWrite}`);
  }
  if (files.length) {
    const plan = encodeUtf8Base64(JSON.stringify(files));
    win.push(`node -e "const fs=require('fs'),p=require('path'),os=require('os');for(const f of JSON.parse(Buffer.from('${plan}','base64').toString('utf8'))){const v=p.join(os.homedir(),f.dir,f.file);fs.mkdirSync(p.dirname(v),{recursive:true});if(f.ifMissing&&fs.existsSync(v))continue;if(fs.existsSync(v))fs.copyFileSync(v,v+'.bak');fs.writeFileSync(v,f.content,{mode:384});}"`, "if errorlevel 1 exit /b 1");
  }
  ps.push(`Write-Host ${psQuote(after)}`); sh.push(`printf '%s\\n' ${shQuote(after)}`); win.push(`echo ${after}`);
  return { config, downloadFilename: claudeImport ? "buybit-claude-desktop.json" : files[0]?.file, path: claudeImport ? "Claude Desktop → Configure Third-Party Inference → Import configuration" : files[0] ? `~/${[files[0].dir, files[0].file].filter(Boolean).join("/")}` : "Application settings", after, commands: { powershell: ps.join("\n"), bash: sh.join("\n"), cmd: win.join("\r\n") }, installer: Boolean(pkg), openAiBaseUrl, anthropicBaseUrl };
}

// Browser and Node compatible UTF-8/base64 encoding, including non-ASCII keys.
function encodeUtf8Base64(value: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = new TextEncoder().encode(value); let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    out += alphabet[n >>> 18] + alphabet[(n >>> 12) & 63] + (i + 1 < bytes.length ? alphabet[(n >>> 6) & 63] : "=") + (i + 2 < bytes.length ? alphabet[n & 63] : "=");
  }
  return out;
}
