import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Activity, Eye, EyeOff, KeyRound, LockKeyhole, RefreshCw, Save, WalletCards } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AdminPagination } from "@/components/admin/admin-pagination";

interface UnlimitedAccessStatus {
  configured: boolean;
  balance?: { balanceVnd: number; balanceUsd?: number };
  products?: unknown[];
  vndPerUsd?: number;
  error?: string;
  activity?: { id: string; action: "issued" | "check"; apiKey?: string; actorEmail?: string; actorUserId?: string; guest: boolean; createdAt: string; secretsAvailable: boolean }[];
}

export function UnlimitedAccessSettings() {
  const { toast } = useToast();
  const [apiKey, setApiKey] = useState("");
  const [vndPerUsd, setVndPerUsd] = useState("26000");
  const [activityPage, setActivityPage] = useState(1);
  const [revealTarget, setRevealTarget] = useState<string | null>(null);
  const [revealPassword, setRevealPassword] = useState("");
  const [revealError, setRevealError] = useState("");
  const [revealed, setRevealed] = useState<{ id: string; apiKey?: string } | null>(null);
  const { data, isLoading } = useQuery<UnlimitedAccessStatus>({ queryKey: ["/api/admin/unlimited-access"], refetchInterval: 60_000 });
  const activity = data?.activity || [];
  const pageSize = 10;
  const pageCount = Math.max(1, Math.ceil(activity.length / pageSize));
  const currentPage = Math.min(activityPage, pageCount);
  const visibleActivity = useMemo(() => activity.slice((currentPage - 1) * pageSize, currentPage * pageSize), [activity, currentPage]);

  useEffect(() => {
    if (data?.vndPerUsd) setVndPerUsd(String(data.vndPerUsd));
    if (data?.error) toast({ title: "Unlimited access connection error", description: data.error, variant: "destructive" });
  }, [data?.error, data?.vndPerUsd, toast]);

  useEffect(() => { setRevealed(null); }, [currentPage]);
  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(null), 30_000);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  const reveal = useMutation({
    mutationFn: async ({ id, password }: { id: string; password: string }) => {
      const response = await apiRequest("POST", `/api/admin/unlimited-access/activity/${encodeURIComponent(id)}/reveal`, { password });
      return await response.json() as { id: string; apiKey?: string };
    },
    onSuccess: result => { setRevealed(result); setRevealTarget(null); setRevealPassword(""); setRevealError(""); toast({ title: "API key revealed", description: "It will be hidden automatically after 30 seconds." }); },
    onError: (error: Error) => setRevealError(error.message),
  });
  const submitReveal = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!revealTarget || !revealPassword) return;
    setRevealError("");
    reveal.mutate({ id: revealTarget, password: revealPassword });
  };
  const closeReveal = () => { if (reveal.isPending) return; setRevealTarget(null); setRevealPassword(""); setRevealError(""); };

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["/api/admin/unlimited-access"] }),
      queryClient.invalidateQueries({ queryKey: ["/api/products"] }),
      queryClient.refetchQueries({ queryKey: ["/api/products?admin=true"] }),
    ]);
  };

  const save = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/unlimited-access", { apiKey, vndPerUsd: Number(vndPerUsd) }),
    onSuccess: async response => {
      const result = await response.json() as UnlimitedAccessStatus;
      setApiKey("");
      await invalidate();
      toast({ title: "Catalog synchronized", description: `${result.products?.length || 0} package(s) imported. New products remain disabled until you review them.` });
    },
    onError: (error: Error) => toast({ title: "Provider setup failed", description: error.message, variant: "destructive" }),
  });

  const sync = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/unlimited-access/sync", { vndPerUsd: Number(vndPerUsd) }),
    onSuccess: async () => { await invalidate(); toast({ title: "Catalog updated", description: "Balance and stock were refreshed. Your product edits were preserved." }); },
    onError: (error: Error) => toast({ title: "Sync failed", description: error.message, variant: "destructive" }),
  });

  return <div className="space-y-6">
    <Card>
      <CardHeader><CardTitle className="flex items-center gap-2"><KeyRound className="h-5 w-5 text-primary" />Unlimited access reseller</CardTitle><p className="text-sm text-muted-foreground">Enter the reseller key (rsl_...) here to import products. Customer API keys (sk-...) are checked on the Redeem page and cannot import the catalog. Reseller credentials stay encrypted on the server; newly imported products are disabled for review.</p></CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-4 md:grid-cols-[1fr_190px]"><div className="space-y-2"><Label htmlFor="unlimited-access-api-key">Reseller API key</Label><div className="flex gap-2"><Input id="unlimited-access-api-key" type="password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={data?.configured ? "Enter a new key to rotate it" : "rsl_..."} autoComplete="new-password" /><Button onClick={() => save.mutate()} disabled={!apiKey.trim() || save.isPending}><Save className="h-4 w-4" />Save &amp; sync</Button></div></div><div className="space-y-2"><Label htmlFor="unlimited-access-rate">VND per USD</Label><Input id="unlimited-access-rate" inputMode="numeric" value={vndPerUsd} onChange={event => setVndPerUsd(event.target.value.replace(/[^0-9]/g, ""))} /><p className="text-xs text-muted-foreground">Used only for new default selling prices and stock estimates.</p></div></div>
        {isLoading ? <p className="text-sm text-muted-foreground">Checking connection...</p> : data?.configured && data.balance ? <div className="flex flex-wrap items-center gap-3 border-t pt-4"><Badge variant="outline" className="gap-2"><WalletCards className="h-3.5 w-3.5" />Balance: {data.balance.balanceVnd.toLocaleString()} VND{data.balance.balanceUsd !== undefined ? ` (~$${data.balance.balanceUsd.toFixed(2)})` : ""}</Badge><Button variant="outline" size="sm" onClick={() => sync.mutate()} disabled={sync.isPending}><RefreshCw className={`h-4 w-4 ${sync.isPending ? "animate-spin" : ""}`} />Refresh balance &amp; catalog</Button></div> : <p className="text-sm text-muted-foreground">No reseller key configured.</p>}
      </CardContent>
    </Card>
    <Card><CardHeader><CardTitle className="flex items-center gap-2"><Activity className="h-5 w-5 text-primary" />Unlimited access activity</CardTitle><p className="text-sm text-muted-foreground">Issued keys and successful key checks are listed here. Full keys are masked unless you verify with your admin password.</p></CardHeader><CardContent>{activity.length ? <div className="max-h-72 overflow-auto rounded-lg border"><div className="overflow-x-auto"><table className="w-full min-w-[620px] text-sm"><thead className="bg-muted/50 text-left text-xs text-muted-foreground"><tr><th className="p-3">Date</th><th className="p-3">Action</th><th className="p-3">Visitor</th><th className="p-3">API key</th></tr></thead><tbody>{visibleActivity.map(entry => {
      const isRevealed = revealed?.id === entry.id;
      const shownKey = isRevealed ? revealed?.apiKey : entry.apiKey;
      return <tr className="border-t" key={entry.id}><td className="p-3 text-xs whitespace-nowrap">{new Date(entry.createdAt).toLocaleString()}</td><td className="p-3 whitespace-nowrap">{entry.action === "issued" ? "Key delivered" : "Check API key"}</td><td className="p-3 whitespace-nowrap">{entry.guest ? <Badge variant="secondary">{entry.actorEmail || "Guest"}</Badge> : entry.actorEmail || "Logged-in user"}</td><td className="p-3 font-mono text-xs"><div className="flex max-w-[300px] items-center gap-1"><span className={isRevealed ? "break-all" : "truncate"}>{shownKey || "-"}</span>{entry.secretsAvailable && <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" title={isRevealed ? "Hide key" : "Reveal key (admin password required)"} aria-label={isRevealed ? "Hide key" : "Reveal key"} onClick={() => { if (isRevealed) setRevealed(null); else { setRevealTarget(entry.id); setRevealPassword(""); setRevealError(""); } }}>{isRevealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</Button>}</div></td></tr>;
    })}</tbody></table></div><AdminPagination page={currentPage} pageSize={pageSize} total={activity.length} label="activity entries" onPageChange={setActivityPage} /></div> : <p className="py-6 text-center text-sm text-muted-foreground">No Unlimited access activity recorded yet.</p>}</CardContent></Card>
    <Dialog open={Boolean(revealTarget)} onOpenChange={open => !open && closeReveal()}><DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>Verify admin password</DialogTitle><DialogDescription>Enter your current administrator password to view this API key.</DialogDescription></DialogHeader><form className="space-y-4" onSubmit={submitReveal}><div className="space-y-2"><Label htmlFor="unlimited-access-reveal-password">Admin password</Label><Input id="unlimited-access-reveal-password" type="password" value={revealPassword} onChange={event => setRevealPassword(event.target.value)} autoComplete="current-password" autoFocus disabled={reveal.isPending} /></div>{revealError && <p className="text-sm text-destructive" role="alert">{revealError}</p>}<DialogFooter><Button type="button" variant="outline" onClick={closeReveal} disabled={reveal.isPending}>Cancel</Button><Button type="submit" disabled={!revealPassword || reveal.isPending}><LockKeyhole className="h-4 w-4" />{reveal.isPending ? "Verifying..." : "Reveal API key"}</Button></DialogFooter></form></DialogContent></Dialog>
  </div>;
}
