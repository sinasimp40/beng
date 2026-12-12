import { useMemo, useState } from "react";
import { buildUnlimitedSetup, unlimitedSetupApps, type UnlimitedSetupApp, type UnlimitedSetupProtocol } from "@shared/unlimited-access";
import { downloadConfig } from "@/lib/config-download";
import { SetupAppArtwork } from "@/components/provider-artwork";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Copy, Download } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

type UnlimitedSetupProfile = { protocol?: UnlimitedSetupProtocol; endpoint?: string; models?: string[] };
const APP_NAMES: Record<UnlimitedSetupApp, string> = {
  "claude-desktop": "Claude Desktop", "claude-code": "Claude Code CLI", codex: "Codex CLI",
  opencode: "OpenCode", "roo-code": "Roo Code / Cline", api: "API request / cURL",
};
const APP_NOTES: Partial<Record<UnlimitedSetupApp, string>> = {
  "claude-desktop": "Import this JSON in Claude Desktop under Configure Third-Party Inference. Model discovery and onboarding are enabled.",
  "claude-code": "The installer configures Claude Code and backs up existing settings before replacing them.",
  opencode: "Save or install this OpenCode provider configuration, then select the listed model.",
  "roo-code": "Enter the displayed provider, base URL, API key, and model in the extension settings.",
};
export function UnlimitedAccessSetup({ apiKey, setup, copy }: { apiKey: string; setup?: UnlimitedSetupProfile; copy: (value: string, title?: string) => Promise<void> }) {
  const protocol = setup?.protocol || "unknown";
  const apps = unlimitedSetupApps(protocol);
  const [selected, setSelected] = useState<UnlimitedSetupApp>(apps[0]);
  const app = apps.includes(selected) ? selected : apps[0];
  const models = setup?.models || [];
  const [selectedModel, setSelectedModel] = useState("");
  const [os, setOs] = useState<"powershell" | "cmd" | "bash">("powershell");
  const model = models.includes(selectedModel) ? selectedModel : models[0] || "YOUR_MODEL";
  const origin = window.location.origin;
  const generated = useMemo(() => buildUnlimitedSetup({
    origin, protocol, endpoint: setup?.endpoint, app, apiKey, models, model,
  }), [origin, protocol, setup?.endpoint, app, apiKey, models.join("|"), model]);
  return <div className="min-w-0 space-y-5">
    <Card><CardHeader><CardTitle>Quick setup</CardTitle><p className="text-sm text-muted-foreground">Choose an application supported by this product. Configurations connect through the current BuyBit domain.</p></CardHeader><CardContent className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{apps.map(id => <button key={id} type="button" onClick={() => setSelected(id)} className={`flex min-w-0 items-center gap-3 rounded-xl border p-3 text-left ${id === app ? "border-primary bg-primary/10 ring-1 ring-primary" : "hover:border-primary/50"}`}><SetupAppArtwork id={id} /><span className="min-w-0 break-words text-sm font-medium">{APP_NAMES[id]}</span></button>)}</div>
      {app === "claude-desktop" && <p className="rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">Supported models are discovered automatically. The import file marks onboarding complete and enables model discovery.</p>}
      {app !== "claude-desktop" && models.length > 0 && <label className="block max-w-xl space-y-2 text-sm"><span className="font-medium">Default model</span><select className="h-10 w-full rounded-md border bg-background px-3" value={model} onChange={event => setSelectedModel(event.target.value)}>{models.map(id => <option key={id} value={id}>{id}</option>)}</select></label>}
      <p className="text-xs text-muted-foreground">Key verified. Configurations use this API key.</p>
    </CardContent></Card>
    <Card><CardHeader><CardTitle>{app === "claude-desktop" ? "Claude Desktop import JSON" : `Configuration for ${APP_NAMES[app]}`}</CardTitle><p className="text-sm text-muted-foreground">{APP_NOTES[app] || "Use the exact protocol, endpoint, and model assigned to this product."}</p>{generated.path && <p className="font-mono text-xs text-muted-foreground">{generated.path}</p>}</CardHeader><CardContent className="space-y-4">
      {generated.installer && <section className="space-y-3 rounded-lg border p-4"><div><h3 className="text-sm font-semibold">Install and configure {APP_NAMES[app]}</h3><p className="mt-1 text-xs text-muted-foreground">Choose your terminal. The command installs the app and writes a BuyBit gateway configuration using the selected model.</p></div><Tabs value={os} onValueChange={value => setOs(value as typeof os)}><TabsList className="grid w-full max-w-md grid-cols-3"><TabsTrigger value="powershell">Windows PowerShell</TabsTrigger><TabsTrigger value="cmd">Windows CMD</TabsTrigger><TabsTrigger value="bash">macOS / Linux</TabsTrigger></TabsList></Tabs><pre className="max-h-72 overflow-auto rounded-lg bg-muted p-4 text-xs leading-6">{generated.commands[os]}</pre><Button onClick={() => void copy(generated.commands[os], "Setup command copied")}><Copy className="mr-2 h-4 w-4" />Copy command</Button></section>}
      <pre className="max-h-[430px] overflow-auto rounded-lg bg-muted p-4 text-xs leading-6">{generated.config}</pre><div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => void copy(generated.config, "Configuration copied")}><Copy className="mr-2 h-4 w-4" />Copy configuration</Button>{generated.downloadFilename && <Button variant="outline" onClick={() => downloadConfig(generated.downloadFilename!, generated.config)}><Download className="mr-2 h-4 w-4" />Download configuration</Button>}</div>
      <p className="break-all text-xs text-muted-foreground">OpenAI-compatible base URL: <code>{generated.openAiBaseUrl}</code><br />Anthropic-compatible base URL: <code>{generated.anthropicBaseUrl}</code></p>
    </CardContent></Card>
  </div>;
}
