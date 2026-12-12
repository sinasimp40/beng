import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Activity, Copy, Eye, EyeOff, KeyRound, LockKeyhole, RefreshCw, Save, WalletCards } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AdminPagination } from "@/components/admin/admin-pagination";

interface TokenAccessStatus {
  configured: boolean;
  balance?: { balance_vnd: number; discount_bps?: number; tier?: string };
  products?: unknown[];
  error?: string;
  vndPerUsd?: number;
  activity?: { id: string; action: "redeem_new" | "redeem_renew" | "check"; code?: string; apiKey?: string; actorEmail?: string; guest?: boolean; createdAt: string; secretsAvailable: boolean }[];
}

export function TokenAccessSettings() {
  const { toast } = useToast();
  const [apiKey, setApiKey] = useState("");
  const [vndPerUsd, setVndPerUsd] = useState("26000");
  const { data, isLoading } = useQuery<TokenAccessStatus>({ queryKey: ["/api/admin/token-access"], refetchInterval: 60_000 });
  const [activityPage, setActivityPage] = useState(1);
  const [revealTarget, setRevealTarget] = useState<{ id: string; action: "redeem_new" | "redeem_renew" | "check" } | null>(null);
  const [revealPassword, setRevealPassword] = useState("");
  const [revealError, setRevealError] = useState("");
  const [revealed, setRevealed] = useState<{ id: string; code?: string; apiKey?: string } | null>(null);
  const activityPageSize = 10;
  const activity = data?.activity || [];
  const activityPageCount = Math.max(1, Math.ceil(activity.length / activityPageSize));
  const currentActivityPage = Math.min(activityPage, activityPageCount);
  const visibleActivity = useMemo(() => activity.slice((currentActivityPage - 1) * activityPageSize, currentActivityPage * activityPageSize), [activity, currentActivityPage]);

  useEffect(() => {
    if (data?.error) toast({ title: "Token access connection error", description: data.error, variant: "destructive" });
    if (data?.vndPerUsd) setVndPerUsd(String(data.vndPerUsd));
  }, [data?.error, data?.vndPerUsd, toast]);

  useEffect(() => {
    setRevealed(null);
  }, [currentActivityPage]);

  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(null), 30_000);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  const reveal = useMutation({
    mutationFn: async ({ id, password }: { id: string; password: string }) => {
      const response = await apiRequest("POST", `/api/admin/token-access/activity/${encodeURIComponent(id)}/reveal`, { password });
      return await response.json() as { id: string; code?: string; apiKey?: string };
    },
    onSuccess: result => {
      setRevealed(result);
      setRevealTarget(null);
      setRevealPassword("");
      setRevealError("");
      toast({ title: "Secrets revealed", description: "They will be hidden automatically after 30 seconds." });
    },
    onError: (error: Error) => setRevealError(error.message),
  });

  const submitReveal = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!revealTarget || !revealPassword) return;
    setRevealError("");
    reveal.mutate({ id: revealTarget.id, password: revealPassword });
  };

  const closeReveal = () => {
    if (reveal.isPending) return;
    setRevealTarget(null);
    setRevealPassword("");
    setRevealError("");
  };

  const copySecret = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast({ title: `${label} copied`, description: "The value was copied to your clipboard." });
    } catch {
      toast({ title: "Copy failed", description: "Your browser blocked clipboard access.", variant: "destructive" });
    }
  };

  const invalidate = async () => {
    queryClient.invalidateQueries({ queryKey: ["/api/admin/token-access"] });
    queryClient.invalidateQueries({ queryKey: ["/api/products"] });
    await queryClient.refetchQueries({ queryKey: ["/api/products?admin=true"] });
  };
  const save = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/token-access", { apiKey, vndPerUsd: Number(vndPerUsd) }),
    onSuccess: async response => { const result = await response.json() as TokenAccessStatus; setApiKey(""); await invalidate(); toast({ title: "Token access catalog synchronized", description: `${result.products?.length || 0} product(s) are ready for your pricing and content edits.` }); },
    onError: (error: Error) => toast({ title: "Token access setup failed", description: error.message, variant: "destructive" }),
  });
  const sync = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/token-access/sync", { vndPerUsd: Number(vndPerUsd) }),
    onSuccess: async () => { await invalidate(); toast({ title: "Token access catalog updated", description: "Balance, stock, and availability were refreshed. Your product edits were kept." }); },
    onError: (error: Error) => toast({ title: "Sync failed", description: error.message, variant: "destructive" }),
  });

  return <div className="space-y-6">
    <Card className="bg-card border-card-border">
      <CardHeader><CardTitle className="flex items-center gap-2"><KeyRound className="h-5 w-5 text-primary" />Token access reseller</CardTitle><p className="text-sm text-muted-foreground">Only administrators can see balance and sync details. Manual product prices, names, images, and descriptions are never overwritten by refresh.</p></CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-4 md:grid-cols-[1fr_190px]"><div className="space-y-2"><Label htmlFor="token-access-api-key">Reseller API key</Label><div className="flex gap-2"><Input id="token-access-api-key" type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={data?.configured ? "Enter a new key to rotate it" : "MR-..."} autoComplete="new-password" /><Button onClick={() => save.mutate()} disabled={!apiKey.trim() || save.isPending}><Save className="h-4 w-4" />Save & sync</Button></div></div><div className="space-y-2"><Label htmlFor="token-access-rate">VND per USD</Label><Input id="token-access-rate" inputMode="numeric" value={vndPerUsd} onChange={e => setVndPerUsd(e.target.value.replace(/[^0-9]/g, ""))} /><p className="text-xs text-muted-foreground">For new imported default prices only.</p></div></div>
        {isLoading ? <p className="text-sm text-muted-foreground">Checking connection...</p> : data?.configured && data.balance ? <div className="flex flex-wrap items-center gap-3 border-t pt-4"><Badge variant="outline" className="gap-2"><WalletCards className="h-3.5 w-3.5" />Balance: {data.balance.balance_vnd.toLocaleString()} VND</Badge>{data.balance.tier && <Badge variant="secondary">{data.balance.tier}</Badge>}<Button variant="outline" size="sm" onClick={() => sync.mutate()} disabled={sync.isPending}><RefreshCw className={`h-4 w-4 ${sync.isPending ? "animate-spin" : ""}`} />Refresh balance & catalog</Button></div> : <p className="text-sm text-muted-foreground">No reseller key configured.</p>}
      </CardContent>
    </Card>
    <Card className="bg-card border-card-border">
      <CardHeader><CardTitle className="flex items-center gap-2"><Activity className="h-5 w-5 text-primary" />Redeem activity</CardTitle><p className="text-sm text-muted-foreground">Codes and API keys stay masked by default. New activity can be viewed only after entering your admin password each time.</p></CardHeader>
      <CardContent>{activity.length ? <div className="max-h-72 overflow-auto rounded-lg border"><div className="overflow-x-auto"><table className="w-full min-w-[660px] text-sm"><thead className="bg-muted/50 text-left text-xs text-muted-foreground"><tr><th className="p-3">Time</th><th className="p-3">Action</th><th className="p-3">Visitor</th><th className="p-3">Code</th><th className="p-3">API key</th></tr></thead><tbody>{visibleActivity.map(entry => {
        const isRevealed = revealed?.id === entry.id;
        const code = isRevealed ? revealed?.code : entry.code;
        const activityApiKey = isRevealed ? revealed?.apiKey : entry.apiKey;
        const toggleReveal = () => isRevealed ? setRevealed(null) : (setRevealTarget(entry), setRevealPassword(""), setRevealError(""));
        return <tr className="border-t" key={entry.id}><td className="p-3 text-xs whitespace-nowrap">{new Date(entry.createdAt).toLocaleString()}</td><td className="p-3 whitespace-nowrap">{entry.action === "redeem_new" ? "Create new key" : entry.action === "redeem_renew" ? "Add to existing key" : "Check API key"}</td><td className="p-3 whitespace-nowrap">{entry.guest === true ? <Badge variant="secondary">Guest</Badge> : entry.guest === false ? entry.actorEmail || "Logged-in user" : <span className="text-muted-foreground">Unknown (older log)</span>}</td><td className="p-3 font-mono text-xs"><div className="flex max-w-[220px] items-center gap-1"><span className={isRevealed ? "break-all" : "truncate"}>{code || "-"}</span>{isRevealed && code && <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" title="Copy code" aria-label="Copy code" onClick={() => void copySecret(code, "Code")}><Copy className="h-3.5 w-3.5" /></Button>}</div></td><td className="p-3 font-mono text-xs"><div className="flex max-w-[280px] items-center gap-1"><span className={isRevealed ? "break-all" : "truncate"}>{activityApiKey || "-"}</span>{isRevealed && activityApiKey && <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" title="Copy API key" aria-label="Copy API key" onClick={() => void copySecret(activityApiKey, "API key")}><Copy className="h-3.5 w-3.5" /></Button>}{entry.secretsAvailable ? <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" title={isRevealed ? "Hide secrets" : "View secrets (admin password required)"} aria-label={isRevealed ? "Hide secrets" : "View secrets"} onClick={toggleReveal}>{isRevealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</Button> : <span className="inline-flex shrink-0 items-center" title="Older log: full values were not retained"><LockKeyhole className="h-4 w-4 text-muted-foreground" /></span>}</div></td></tr>;
      })}</tbody></table></div><AdminPagination page={currentActivityPage} pageSize={activityPageSize} total={activity.length} label="activity entries" onPageChange={setActivityPage} /></div> : <p className="py-6 text-center text-sm text-muted-foreground">No redeem activity recorded yet.</p>}</CardContent>
    </Card>
    <Dialog open={Boolean(revealTarget)} onOpenChange={open => !open && closeReveal()}>
      <DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>Verify admin password</DialogTitle><DialogDescription>Enter the password for your current administrator account to view this activity’s full code and API key.</DialogDescription></DialogHeader><form className="space-y-4" onSubmit={submitReveal}><div className="space-y-2"><Label htmlFor="token-access-reveal-password">Admin password</Label><Input id="token-access-reveal-password" type="password" value={revealPassword} onChange={event => setRevealPassword(event.target.value)} autoComplete="current-password" autoFocus disabled={reveal.isPending} /></div>{revealError && <p className="text-sm text-destructive" role="alert">{revealError}</p>}<DialogFooter><Button type="button" variant="outline" onClick={closeReveal} disabled={reveal.isPending}>Cancel</Button><Button type="submit" disabled={!revealPassword || reveal.isPending}><LockKeyhole className="h-4 w-4" />{reveal.isPending ? "Verifying..." : "Reveal secrets"}</Button></DialogFooter></form></DialogContent>
    </Dialog>
  </div>;
}
