import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Activity, KeyRound, RefreshCw, Save, WalletCards } from "lucide-react";

interface AdditionalStatus {
  configured: boolean;
  balance?: { balanceVnd: number; balanceUsd?: number };
  products?: unknown[];
  vndPerUsd?: number;
  error?: string;
}

export function VietcodSettings() {
  const { toast } = useToast();
  const [apiKey, setApiKey] = useState("");
  const [vndPerUsd, setVndPerUsd] = useState("26000");
  const { data, isLoading } = useQuery<AdditionalStatus>({ queryKey: ["/api/admin/vietcod"], refetchInterval: 60_000 });

  useEffect(() => {
    if (data?.vndPerUsd) setVndPerUsd(String(data.vndPerUsd));
    if (data?.error) toast({ title: "Additional provider connection error", description: data.error, variant: "destructive" });
  }, [data?.error, data?.vndPerUsd, toast]);

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["/api/admin/vietcod"] }),
      queryClient.invalidateQueries({ queryKey: ["/api/products"] }),
      queryClient.refetchQueries({ queryKey: ["/api/products?admin=true"] }),
    ]);
  };

  const save = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/vietcod", { apiKey, vndPerUsd: Number(vndPerUsd) }),
    onSuccess: async response => {
      const result = await response.json() as AdditionalStatus;
      setApiKey("");
      await invalidate();
      toast({ title: "Catalog synchronized", description: `${result.products?.length || 0} package(s) imported. New products remain disabled until you review them.` });
    },
    onError: (error: Error) => toast({ title: "Provider setup failed", description: error.message, variant: "destructive" }),
  });

  const sync = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/vietcod/sync", { vndPerUsd: Number(vndPerUsd) }),
    onSuccess: async () => { await invalidate(); toast({ title: "Catalog updated", description: "Balance and stock were refreshed. Your product edits were preserved." }); },
    onError: (error: Error) => toast({ title: "Sync failed", description: error.message, variant: "destructive" }),
  });

  return <div className="space-y-6">
    <Card>
      <CardHeader><CardTitle className="flex items-center gap-2"><KeyRound className="h-5 w-5 text-primary" />Additional API provider</CardTitle><p className="text-sm text-muted-foreground">Reseller credentials stay encrypted on the server. Catalog refresh updates provider data and wallet-based stock, while preserving manual BuyBit prices and product edits. Newly imported items are disabled for review.</p></CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-4 md:grid-cols-[1fr_190px]"><div className="space-y-2"><Label htmlFor="vietcod-api-key">Reseller API key</Label><div className="flex gap-2"><Input id="vietcod-api-key" type="password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={data?.configured ? "Enter a new key to rotate it" : "rsl_..."} autoComplete="new-password" /><Button onClick={() => save.mutate()} disabled={!apiKey.trim() || save.isPending}><Save className="h-4 w-4" />Save &amp; sync</Button></div></div><div className="space-y-2"><Label htmlFor="vietcod-rate">VND per USD</Label><Input id="vietcod-rate" inputMode="numeric" value={vndPerUsd} onChange={event => setVndPerUsd(event.target.value.replace(/[^0-9]/g, ""))} /><p className="text-xs text-muted-foreground">Used only for new default selling prices and stock estimates.</p></div></div>
        {isLoading ? <p className="text-sm text-muted-foreground">Checking connection...</p> : data?.configured && data.balance ? <div className="flex flex-wrap items-center gap-3 border-t pt-4"><Badge variant="outline" className="gap-2"><WalletCards className="h-3.5 w-3.5" />Balance: {data.balance.balanceVnd.toLocaleString()} VND{data.balance.balanceUsd !== undefined ? ` (~$${data.balance.balanceUsd.toFixed(2)})` : ""}</Badge><Button variant="outline" size="sm" onClick={() => sync.mutate()} disabled={sync.isPending}><RefreshCw className={`h-4 w-4 ${sync.isPending ? "animate-spin" : ""}`} />Refresh balance &amp; catalog</Button></div> : <p className="text-sm text-muted-foreground">No reseller key configured.</p>}
      </CardContent>
    </Card>
    <Card><CardHeader><CardTitle className="flex items-center gap-2"><Activity className="h-5 w-5 text-primary" />Product sync behavior</CardTitle></CardHeader><CardContent className="space-y-2 text-sm text-muted-foreground"><p>• Catalog and balance refresh automatically every five minutes and on checkout validation.</p><p>• Provider stock reflects affordable units from the reseller wallet. Products removed upstream are marked unavailable without deleting your product records.</p><p>• Names, descriptions, images, and prices you edit manually are retained. Newly imported packages stay disabled until you enable them.</p><p>• Customer API settings use BuyBit-branded base URLs. Usage checks work only for API keys issued by a BuyBit provider order.</p></CardContent></Card>
  </div>;
}
