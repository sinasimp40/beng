import { useMemo, useState } from "react";
import { buildCreditSetup, creditApps, type CreditCatalog, type CreditFamily, type CreditSetupApp } from "@shared/credit-access";
import { downloadConfig } from "@/lib/config-download";
import { SetupAppArtwork } from "@/components/provider-artwork";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Copy, Download } from "lucide-react";

const APP_NAMES: Record<CreditSetupApp, string> = { "claude-code": "Claude Code CLI", "claude-desktop": "Claude Desktop", codex: "Codex CLI", opencode: "OpenCode", "roo-code": "Roo Code / Cline" };
const APP_CONFIG_NOTES: Record<CreditSetupApp, string> = {
  "claude-code": "Download this JSON for Claude Desktop and use Import configuration under Configure Third-Party Inference. The CLI installer above writes the separate Claude Code settings and model mappings automatically.",
  "claude-desktop": "Download this JSON, open Developer → Configure Third-Party Inference in Claude Desktop, then choose Import configuration. Test the connection and apply changes. Model discovery is enabled.",
  codex: "Codex CLI TOML. Use the installer above or save this content as ~/.codex/config.toml. Do not rename it to .json.",
  opencode: "OpenCode JSON. Use the installer above or save this file at the path shown. It is specific to OpenCode.",
  "roo-code": "Manual settings for Roo Code / Cline. Enter these values in the extension settings; this is not an import file.",
};
export function CreditAccessSetup({ family, apiKey, catalog, loading, error, copy }: { family: CreditFamily; apiKey: string; catalog?: CreditCatalog; loading: boolean; error: boolean; copy: (value: string, title?: string) => Promise<void> }) {
  const apps = creditApps(family) as CreditSetupApp[];
  const [selectedApp, setSelectedApp] = useState<CreditSetupApp>(apps[0]);
  const app = apps.includes(selectedApp) ? selectedApp : apps[0];
  const claudeImport = app === "claude-code" || app === "claude-desktop";
  const [os, setOs] = useState<"powershell" | "cmd" | "bash">("powershell");
  const [selection, setSelection] = useState<Record<string, string>>({});
  const models = (catalog?.models[family] || []).map(model => model.id);
  const defaults = catalog?.defaults?.[family] || {};
  const choose = (name: string, fallback?: string) => models.includes(selection[name]) ? selection[name] : models.includes(fallback || "") ? fallback! : models[0] || "YOUR_MODEL";
  const model = choose("model", family === "claude" ? defaults.opus : defaults.model);
  const opus = choose("opus", defaults.opus), sonnet = choose("sonnet", defaults.sonnet), haiku = choose("haiku", defaults.haiku);
  const origin = window.location.origin;
  const setup = useMemo(() => buildCreditSetup({ origin, family, app, apiKey, models, model, opus, sonnet, haiku }), [origin, family, app, apiKey, models.join("|"), model, opus, sonnet, haiku]);
  const field = (label: string, name: string, value: string) => <label className="min-w-0 space-y-2 text-sm"><span className="font-medium">{label}</span><select className="h-10 w-full min-w-0 rounded-md border bg-background px-3" value={value} onChange={event => setSelection(previous => ({ ...previous, [name]: event.target.value }))}>{models.map(id => <option key={id} value={id}>{id}</option>)}</select></label>;
  return <div className="min-w-0 space-y-5">
    <Card><CardHeader><CardTitle>Quick setup · {family === "claude" ? "Claude" : "GPT / Codex"} credit access</CardTitle><p className="text-sm text-muted-foreground">Choose an application supported by your plan. Your configuration connects through the current BuyBit domain.</p></CardHeader><CardContent className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{apps.map(id => <button key={id} type="button" onClick={() => setSelectedApp(id)} className={`flex min-w-0 items-center gap-3 rounded-xl border p-3 text-left ${id === app ? "border-primary bg-primary/10 ring-1 ring-primary" : "hover:border-primary/50"}`}><SetupAppArtwork id={id} /><span className="min-w-0 break-words text-sm font-medium">{APP_NAMES[id]}</span></button>)}</div>
      {app === "claude-desktop" ? <p className="rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">Supported models are discovered automatically when Claude Desktop connects. No manual model mapping is required in this import file.</p> : loading ? <p role="status" className="text-sm text-muted-foreground">Loading supported models…</p> : error || !models.length ? <p role="alert" className="text-sm text-destructive">The credit model catalog is unavailable. Refresh to try again before generating a configuration.</p> : <div className={`grid min-w-0 gap-4 ${app === "claude-code" ? "sm:grid-cols-3" : "sm:grid-cols-1"}`}>{app === "claude-code" ? <>{field("Opus (default)", "opus", opus)}{field("Sonnet", "sonnet", sonnet)}{field("Haiku", "haiku", haiku)}</> : field("Default model", "model", model)}</div>}
      <p className="break-all text-xs text-muted-foreground">{apiKey ? `Verified key: ${apiKey.slice(0, 7)}••••${apiKey.slice(-4)}` : "Redeem this code, or check its API key, to generate your personal installation commands."}</p>
    </CardContent></Card>
    {apiKey && (app === "claude-desktop" || models.length > 0 && !error) && <>
      {setup.installer && <Card><CardHeader><CardTitle>Install and configure {APP_NAMES[app]}</CardTitle><p className="text-sm text-muted-foreground">Requires Node.js and npm. The command installs the application and backs up existing configuration files before replacing them. Run it as your normal user.</p></CardHeader><CardContent className="min-w-0 space-y-4"><div className="flex flex-wrap gap-2">{([['powershell', 'Windows PowerShell'], ['cmd', 'Windows CMD'], ['bash', 'macOS / Linux']] as const).map(([id, label]) => <Button key={id} size="sm" variant={os === id ? "default" : "outline"} onClick={() => setOs(id)}>{label}</Button>)}</div><pre className="max-h-80 max-w-full overflow-auto rounded-lg bg-muted p-4 text-xs leading-6">{setup.commands[os]}</pre><Button onClick={() => void copy(setup.commands[os], "Setup command copied")}><Copy className="mr-2 h-4 w-4" />Copy setup command</Button></CardContent></Card>}
      <Card><CardHeader><CardTitle>{claudeImport ? "Claude Desktop import JSON" : setup.installer ? `${APP_NAMES[app]} configuration` : `Settings for ${APP_NAMES[app]}`}</CardTitle><p className="break-all font-mono text-xs text-muted-foreground">{setup.path}</p><p className="text-sm leading-5 text-muted-foreground">{APP_CONFIG_NOTES[app]}</p></CardHeader><CardContent className="min-w-0 space-y-4"><pre className="max-h-96 max-w-full overflow-auto rounded-lg bg-muted p-4 text-xs leading-6">{setup.config}</pre><div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => void copy(setup.config, "Configuration copied")}><Copy className="mr-2 h-4 w-4" />{claudeImport ? "Copy import JSON" : "Copy configuration"}</Button>{setup.downloadFilename && <Button variant="outline" onClick={() => downloadConfig(setup.downloadFilename!, setup.config)}><Download className="mr-2 h-4 w-4" />{claudeImport ? "Download import JSON" : "Download file"}</Button>}</div><p className="text-sm text-muted-foreground">{setup.after}</p><p className="break-all text-xs text-muted-foreground">OpenAI / Responses: <code>{setup.openAiBaseUrl}</code><br />Anthropic: <code>{setup.anthropicBaseUrl}</code></p></CardContent></Card>
    </>}
  </div>;
}
