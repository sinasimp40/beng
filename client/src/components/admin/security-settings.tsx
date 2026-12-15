import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Loader2, Shield, Trash2 } from "lucide-react";

interface Block { id: string; target: "ip" | "user"; value: string; reason: string; createdAt: string; expiresAt: string; createdBy: string }
interface Settings { enabled: boolean; attemptLimit: number; windowMinutes: number; blockDurationMinutes: number; supportTelegram: string; manualBlocks: Block[]; autoBlocks: Block[] }
type DurationUnit = "minutes" | "hours" | "days";
const durationFactor: Record<DurationUnit, number> = { minutes: 1, hours: 60, days: 1440 };
function splitDuration(minutes: number): { value: string; unit: DurationUnit } {
  if (minutes % 1440 === 0) return { value: String(minutes / 1440), unit: "days" };
  if (minutes % 60 === 0) return { value: String(minutes / 60), unit: "hours" };
  return { value: String(minutes), unit: "minutes" };
}
export function SecuritySettings() {
  const { toast } = useToast();
  const [enabled, setEnabled] = useState(true);
  const [attemptLimit, setAttemptLimit] = useState("5");
  const [windowMinutes, setWindowMinutes] = useState("30");
  const [blockDurationValue, setBlockDurationValue] = useState("1");
  const [blockDurationUnit, setBlockDurationUnit] = useState<DurationUnit>("hours");
  const [supportTelegram, setSupportTelegram] = useState("");
  const [target, setTarget] = useState<"ip" | "user">("ip");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [durationValue, setDurationValue] = useState("1");
  const [durationUnit, setDurationUnit] = useState<DurationUnit>("hours");
  const { data, isLoading } = useQuery<Settings>({ queryKey: ["/api/security/settings"], refetchInterval: 3000, staleTime: 0 });
  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setAttemptLimit(String(data.attemptLimit));
    setWindowMinutes(String(data.windowMinutes));
    setSupportTelegram(data.supportTelegram || "");
    const defaultDuration = splitDuration(data.blockDurationMinutes);
    setBlockDurationValue(defaultDuration.value);
    setBlockDurationUnit(defaultDuration.unit);
  }, [data]);
  const blocks = useMemo(() => [...(data?.manualBlocks || []), ...(data?.autoBlocks || [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)), [data]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/security/settings"] });
  const save = useMutation({
    mutationFn: () => apiRequest("PUT", "/api/security/settings", { enabled, attemptLimit: Number(attemptLimit), windowMinutes: Number(windowMinutes), blockDurationMinutes: Number(blockDurationValue) * durationFactor[blockDurationUnit], supportTelegram }),
    onSuccess: async response => { const saved = await response.json() as Settings; setEnabled(saved.enabled); setAttemptLimit(String(saved.attemptLimit)); setWindowMinutes(String(saved.windowMinutes)); setSupportTelegram(saved.supportTelegram || ""); const defaultDuration = splitDuration(saved.blockDurationMinutes); setBlockDurationValue(defaultDuration.value); setBlockDurationUnit(defaultDuration.unit); await refresh(); toast({ title: "Security settings saved" }); },
    onError: (error: Error) => toast({ title: "Could not save settings", description: error.message, variant: "destructive" }),
  });
  const add = useMutation({
    mutationFn: () => apiRequest("POST", "/api/security/blocks", { target, value, reason, durationMinutes: Number(durationValue) * durationFactor[durationUnit] }),
    onSuccess: async () => { setValue(""); setReason(""); await refresh(); toast({ title: "Block added" }); },
    onError: (error: Error) => toast({ title: "Could not add block", description: error.message, variant: "destructive" }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/security/blocks/${encodeURIComponent(id)}`),
    onSuccess: async () => { await refresh(); toast({ title: "Block removed" }); },
    onError: (error: Error) => toast({ title: "Could not remove block", description: error.message, variant: "destructive" }),
  });
  return <div className="space-y-6">
    <Card><CardHeader><CardTitle className="flex items-center gap-2"><Shield className="h-5 w-5" /> Checkout protection</CardTitle><CardDescription>Repeated unconfirmed order attempts are counted per account and per IP. Confirmed payments are excluded. Admin accounts are exempt.</CardDescription></CardHeader><CardContent className="space-y-5">
      <div className="flex items-center justify-between rounded-lg border p-4"><div><Label htmlFor="security-enabled">Automatic protection</Label><p className="text-sm text-muted-foreground">Restrict checkout when the configured attempt limit is reached.</p></div><Switch id="security-enabled" checked={enabled} onCheckedChange={setEnabled} /></div>
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-2"><Label htmlFor="security-attempt-limit">Unconfirmed attempts before block</Label><Input id="security-attempt-limit" type="number" min={2} max={100} value={attemptLimit} onChange={event => setAttemptLimit(event.target.value)} /></div>
        <div className="space-y-2"><Label htmlFor="security-window">Time window for these orders (minutes)</Label><Input id="security-window" type="number" min={1} max={10080} value={windowMinutes} onChange={event => setWindowMinutes(event.target.value)} /><p className="text-xs text-muted-foreground">All attempts must happen within this time. The block applies as soon as the limit is reached.</p></div>
        <div className="space-y-2"><Label htmlFor="security-duration">Default block duration</Label><div className="flex gap-2"><Input id="security-duration" type="number" min={1} max={blockDurationUnit === "days" ? 365 : blockDurationUnit === "hours" ? 8760 : 525600} value={blockDurationValue} onChange={event => setBlockDurationValue(event.target.value)} /><Select value={blockDurationUnit} onValueChange={v => setBlockDurationUnit(v as DurationUnit)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="minutes">Minutes</SelectItem><SelectItem value="hours">Hours</SelectItem><SelectItem value="days">Days</SelectItem></SelectContent></Select></div></div>
      </div><p className="text-xs text-muted-foreground">Only unpaid or unconfirmed orders are counted. A confirmed payment is excluded. Changing defaults does not extend active blocks.</p>
      <div className="max-w-xl space-y-2"><Label htmlFor="security-telegram">Support Telegram link or username</Label><Input id="security-telegram" value={supportTelegram} onChange={event => setSupportTelegram(event.target.value)} placeholder="@yourusername or https://t.me/yourusername" maxLength={80} /><p className="text-xs text-muted-foreground">This contact appears on the unavailable page for blocked visitors. Leave blank to show the general support message.</p></div>
      <Button onClick={() => save.mutate()} disabled={save.isPending || !Number.isInteger(Number(attemptLimit)) || !Number.isInteger(Number(windowMinutes)) || !Number.isInteger(Number(blockDurationValue)) || Number(blockDurationValue) < 1 || Number(blockDurationValue) * durationFactor[blockDurationUnit] > 525600}>{save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save protection settings</Button>
    </CardContent></Card>
    <Card><CardHeader><CardTitle>Block an IP or account</CardTitle><CardDescription>A block restricts site access for that IP or account. Existing payment confirmations and webhooks continue to work.</CardDescription></CardHeader><CardContent className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2"><Label>Block type</Label><Select value={target} onValueChange={v => setTarget(v as "ip" | "user")}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="ip">IP address</SelectItem><SelectItem value="user">Account email or user ID</SelectItem></SelectContent></Select></div>
        <div className="space-y-2"><Label htmlFor="block-value">IP or account</Label><Input id="block-value" value={value} onChange={event => setValue(event.target.value)} placeholder={target === "ip" ? "203.0.113.10" : "customer@example.com"} /></div>
        <div className="space-y-2"><Label htmlFor="block-duration">This block duration</Label><div className="flex gap-2"><Input id="block-duration" type="number" min={1} max={durationUnit === "days" ? 365 : durationUnit === "hours" ? 8760 : 525600} value={durationValue} onChange={event => setDurationValue(event.target.value)} /><Select value={durationUnit} onValueChange={v => setDurationUnit(v as DurationUnit)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="minutes">Minutes</SelectItem><SelectItem value="hours">Hours</SelectItem><SelectItem value="days">Days</SelectItem></SelectContent></Select></div></div>
        <div className="space-y-2"><Label htmlFor="block-reason">Reason (optional)</Label><Input id="block-reason" value={reason} onChange={event => setReason(event.target.value)} maxLength={300} /></div>
      </div><Button onClick={() => add.mutate()} disabled={add.isPending || !value.trim() || !Number.isInteger(Number(durationValue)) || Number(durationValue) < 1 || Number(durationValue) * durationFactor[durationUnit] > 525600}>{add.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Add block</Button>
    </CardContent></Card>
    <Card><CardHeader><CardTitle>Active blocks ({blocks.length})</CardTitle><CardDescription>Refreshes automatically every three seconds.</CardDescription></CardHeader><CardContent>
      {isLoading ? <div className="flex justify-center p-8"><Loader2 className="h-5 w-5 animate-spin" /></div> : blocks.length ? <div className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead>Type</TableHead><TableHead>IP or account</TableHead><TableHead>Reason</TableHead><TableHead>Expires</TableHead><TableHead>Source</TableHead><TableHead /></TableRow></TableHeader><TableBody>{blocks.map(block => <TableRow key={block.id}><TableCell><Badge variant="secondary">{block.target === "ip" ? "IP" : "Account"}</Badge></TableCell><TableCell className="max-w-52 break-all font-mono text-xs">{block.value}</TableCell><TableCell>{block.reason}</TableCell><TableCell className="whitespace-nowrap">{new Date(block.expiresAt).toLocaleString()}</TableCell><TableCell>{block.createdBy === "Automatic protection" ? "Automatic" : "Manual"}</TableCell><TableCell><Button size="sm" variant="ghost" aria-label={`Remove block for ${block.value}`} onClick={() => remove.mutate(block.id)} disabled={remove.isPending}><Trash2 className="h-4 w-4" /></Button></TableCell></TableRow>)}</TableBody></Table></div> : <p className="py-8 text-center text-sm text-muted-foreground">There are no active blocks.</p>}
    </CardContent></Card>
  </div>;
}
