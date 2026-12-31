import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownLeft, Copy, Loader2, ShieldCheck, WalletCards } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useCryptoMinimums } from "@/hooks/use-crypto-minimums";
import { PAYMENT_CURRENCIES, type PaymentCurrency } from "@shared/payment-currencies";
import { eligibleCurrencies, minimumRejectionKey } from "@/components/crypto-availability";

type TopupSummary = { id: string; amountCents: number; payCurrency: string; createdAt: string; status: string; gatewayStatus: string | null };
type Topup = TopupSummary & { payAmount: number | null; payAddress: string | null };
const labels: Record<string, string> = {
  waiting: "Waiting for payment", pending: "Waiting for payment", creating: "Preparing payment",
  confirming: "Confirming payment", confirmed: "Payment confirmed", sending: "Processing payment",
  partially_paid: "Partially paid", finished: "Processing credit", completed: "Credit added",
  expired: "Payment expired", failed: "Payment failed", refunded: "Payment refunded",
};
function statusOf(topup: TopupSummary) {
  return topup.status === "pending" ? topup.gatewayStatus || "pending" : topup.status;
}
type CurrencyChoice = PaymentCurrency | "usdt";
const money = (cents: number) => `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usdtNetworks: Array<{ id: Extract<PaymentCurrency, "usdtbsc" | "usdterc20" | "usdttrc20">; label: string }> = [
  { id: "usdtbsc", label: "BSC (BEP20)" },
  { id: "usdterc20", label: "ERC20" },
  { id: "usdttrc20", label: "TRC20" },
];

export function CreditTopup() {
  const { token, user, refreshUser } = useAuth();
  const { toast } = useToast();
  const [amount, setAmount] = useState("25");
  const [currency, setCurrency] = useState<CurrencyChoice>("btc");
  const [usdtNetwork, setUsdtNetwork] = useState<PaymentCurrency | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [minimumRejected, setMinimumRejected] = useState<Set<string>>(() => new Set());
  const idempotencyKeyRef = useRef<string | null>(null);
  const requestFingerprintRef = useRef<string | null>(null);
  const historyKey = ["/api/credit/topups", user?.id];
  const history = useQuery<TopupSummary[]>({
    queryKey: historyKey, enabled: !!user && !!token, staleTime: 0, refetchInterval: 15000,
    queryFn: async () => (await apiRequest("GET", "/api/credit/topups")).json(),
  });
  const detail = useQuery<Topup>({
    queryKey: ["/api/credit/topup-detail", user?.id, selectedId],
    enabled: !!selectedId && !!user, staleTime: 0,
    queryFn: async () => (await apiRequest("GET", "/api/credit/topups/" + encodeURIComponent(selectedId!))).json(),
    refetchInterval: query => {
      const state = query.state.data?.status;
      return !state || state === "pending" || state === "creating" ? 5000 : false;
    },
  });
  const topup = detail.data;
  const status = topup ? statusOf(topup) : "";
  const terminal = !!topup && ["completed", "expired", "failed", "refunded"].includes(topup.status);
  const dollars = Number(amount);
  const payCurrency = currency === "usdt" ? usdtNetwork : currency;
  const {
    data: minimumData,
    isLoading: minimumsLoading,
    isError: minimumsError,
    refetch: refetchMinimums,
  } = useCryptoMinimums(!topup);
  const eligibleUsdtNetworks = eligibleCurrencies(
    usdtNetworks.map(network => network.id),
    dollars,
    minimumsError || minimumsLoading ? undefined : minimumData?.minimums,
    minimumRejected,
    network => minimumRejectionKey(dollars, network),
  );
  const eligibleCryptoIds = eligibleCurrencies(
    PAYMENT_CURRENCIES.filter(c => !c.id.startsWith("usdt")).map(c => c.id),
    dollars,
    minimumsError || minimumsLoading ? undefined : minimumData?.minimums,
    minimumRejected,
    crypto => minimumRejectionKey(dollars, crypto),
  );
  const selectedCurrencyAvailable = currency === "usdt"
    ? eligibleUsdtNetworks.includes(usdtNetwork as typeof usdtNetworks[number]["id"])
    : eligibleCryptoIds.includes(currency as PaymentCurrency);

  // Purchases can happen while the dashboard's credit updates are disconnected.
  useEffect(() => {
    void refreshUser();
  }, [refreshUser, terminal]);

  const { data: activity = [] } = useQuery<any[]>({
    queryKey: ["/api/credit/activity"],
    enabled: !!token,
    refetchInterval: 15000,
  });

  const createTopup = async () => {
    if (minimumsLoading || minimumsError) {
      toast({ title: "Payment estimates are not ready", description: "Retry the minimum lookup before creating a top-up.", variant: "destructive" });
      return;
    }
    if (!Number.isFinite(dollars) || dollars < 1 || dollars > 10000) {
      toast({ title: "Choose an amount between $1 and $10,000", variant: "destructive" });
      return;
    }
    if (!selectedCurrencyAvailable || !payCurrency) {
      toast({ title: "Choose an available payment method", description: "Select a method currently shown for this top-up amount.", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    try {
      const requestFingerprint = `${Math.round(dollars * 100)}:${payCurrency!.toLowerCase()}`;
      if (requestFingerprintRef.current !== requestFingerprint) {
        requestFingerprintRef.current = requestFingerprint;
        idempotencyKeyRef.current = crypto.randomUUID();
      }
      const idempotencyKey = idempotencyKeyRef.current!;
      const res = await apiRequest("POST", "/api/credit/topups", { amountCents: Math.round(dollars * 100), payCurrency }, { "X-Idempotency-Key": idempotencyKey });
      const data = await res.json();
      queryClient.setQueryData(["/api/credit/topup-detail", user?.id, data.topup.id], data.topup);
      setSelectedId(data.topup.id);
      idempotencyKeyRef.current = null;
      requestFingerprintRef.current = null;
      void queryClient.invalidateQueries({ queryKey: historyKey });
    } catch (e) {
      const message = (e as Error).message;
      if (/minimum|minimal/i.test(message)) {
        setMinimumRejected(previous => {
          const next = new Set(previous);
          next.add(minimumRejectionKey(dollars, payCurrency));
          return next;
        });
      }
      toast({
        title: /minimum|minimal/i.test(message) ? "Amount is below the crypto minimum" : "Top-up could not be created",
        description: message,
        variant: "destructive",
      });
    }
    finally { setSubmitting(false); }
  };
  const copy = (value: string) => { navigator.clipboard.writeText(value); toast({ title: "Copied to clipboard" }); };

  return <div className="grid gap-6 lg:grid-cols-[1.15fr_.85fr]">
    <Card className="col-span-full border-primary/20">
      <CardContent className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-4 sm:px-6">
        <div className="flex items-center gap-3">
          <span className="rounded-lg bg-primary/10 p-2 text-primary">
            <WalletCards className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="font-semibold" id="credit-balance-label">Current balance</h2>
            <p className="text-sm text-muted-foreground">Available to spend</p>
          </div>
        </div>
        <output aria-labelledby="credit-balance-label" className="text-2xl font-bold tabular-nums tracking-tight sm:text-3xl" data-testid="current-credit-balance">
          {user && Number.isSafeInteger(user.creditBalanceCents) ? money(user.creditBalanceCents) : "Unavailable"}
        </output>
      </CardContent>
    </Card>
    <Card className="border-primary/20 overflow-hidden">
      <CardHeader className="border-b border-border/60 bg-primary/[0.04]">
        <CardTitle className="flex items-center gap-2"><WalletCards className="h-5 w-5 text-primary" /> Add account credit</CardTitle>
        <p className="text-sm text-muted-foreground">Fund your balance with crypto. Credit is available only after the payment is completed.</p>
      </CardHeader>
      <CardContent className="p-5 space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor="credit-amount">Amount in USD</Label><Input id="credit-amount" type="number" min="1" max="10000" step="0.01" value={amount} onChange={e => setAmount(e.target.value)} data-testid="input-credit-topup-amount" /><p className="text-xs text-muted-foreground">Minimum $1.00 · Maximum $10,000.00</p></div>
          <div className="space-y-2"><Label>Pay with</Label><Select value={currency} onValueChange={value => { const choice = value as CurrencyChoice; setCurrency(choice); if (choice !== "usdt") setUsdtNetwork(null); }}><SelectTrigger data-testid="select-credit-currency"><SelectValue placeholder="Choose a payment method" /></SelectTrigger><SelectContent>{PAYMENT_CURRENCIES.filter(c => !c.id.startsWith("usdt") && eligibleCryptoIds.includes(c.id)).map(c => <SelectItem value={c.id} key={c.id}>{c.id === "bnbbsc" ? "BNB (BSC) · Native coin" : c.name}</SelectItem>)}{eligibleUsdtNetworks.length > 0 && <SelectItem value="usdt">USDT · Choose network</SelectItem>}</SelectContent></Select>
            {minimumsLoading ? <p className="text-xs text-muted-foreground">Checking payment minimum estimates. Methods stay hidden until the lookup completes.</p> :
              minimumsError ? <div className="flex items-center justify-between gap-3"><p className="text-xs text-destructive">Couldn’t load payment estimates. No methods are available until lookup succeeds.</p><Button type="button" variant="outline" size="sm" onClick={() => refetchMinimums()}>Retry</Button></div> :
                <p className="text-xs text-muted-foreground">Shown methods meet the current minimum estimate; final eligibility is confirmed when the top-up is created. Estimates do not guarantee provider acceptance. Send only on the selected network.</p>}
          </div>
          {currency === "usdt" && <fieldset className="space-y-2 sm:col-span-2" aria-describedby="credit-usdt-network-hint">
            <legend className="text-sm font-medium">USDT network</legend>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {usdtNetworks.filter(network => eligibleUsdtNetworks.includes(network.id)).map(network => {
                const selected = usdtNetwork === network.id;
                return <button
                  key={network.id}
                  type="button"
                  onClick={() => setUsdtNetwork(network.id)}
                  aria-pressed={selected}
                  className={`min-w-0 rounded-md border px-3 py-2.5 text-left transition-colors ${selected ? "border-primary bg-primary/10 text-foreground" : "border-border bg-muted/30 text-muted-foreground hover:border-primary/50"}`}
                  data-testid={`button-credit-usdt-network-${network.id}`}
                >
                  <span className="block text-sm font-medium">{network.label}</span>
                </button>;
              })}
            </div>
            <p id="credit-usdt-network-hint" className="text-xs text-muted-foreground">BSC USDT is a token on BNB Smart Chain; it is not native BNB.</p>
          </fieldset>}
          {!minimumsLoading && !minimumsError && eligibleCryptoIds.length === 0 && eligibleUsdtNetworks.length === 0 && <p className="text-xs text-muted-foreground sm:col-span-2">No payment methods are currently available for this amount. Change the amount or try again later.</p>}
        </div><Button onClick={createTopup} disabled={submitting || minimumsLoading || minimumsError || !selectedCurrencyAvailable || !Number.isFinite(dollars) || dollars < 1 || dollars > 10000} className="w-full gap-2" data-testid="button-create-credit-topup">{submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowDownLeft className="h-4 w-4" />} Create secure top-up</Button>
      </CardContent>
    </Card>
    <Card><CardHeader><CardTitle className="flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-primary" /> Credit activity</CardTitle></CardHeader><CardContent className="space-y-2">{activity.length === 0 ? <p className="text-sm text-muted-foreground py-6 text-center">No credit activity yet.</p> : activity.slice(0, 6).map((tx: any) => <div key={tx.id} className="flex items-center justify-between border-b border-border/60 py-3 last:border-0"><div><p className="text-sm font-medium">{String(tx.type).replaceAll("_", " ")}</p><p className="text-xs text-muted-foreground">{new Date(tx.createdAt).toLocaleString()}</p></div><div className="text-right"><p className={tx.amountCents >= 0 ? "text-green-500 font-semibold" : "text-foreground font-semibold"}>{tx.amountCents >= 0 ? "+" : ""}{money(tx.amountCents)}</p><p className="text-xs text-muted-foreground">Balance {money(tx.balanceAfterCents)}</p></div></div>)}</CardContent></Card>
    <Card className="col-span-full">
      <CardHeader><CardTitle>Top-up history</CardTitle></CardHeader>
      <CardContent>
        {history.isLoading && <p>Loading top-ups…</p>}
        {history.isError && <Button variant="outline" onClick={() => history.refetch()}>Retry loading top-ups</Button>}
        {history.data?.length === 0 && <p className="text-sm text-muted-foreground">No top-ups yet.</p>}
        <ul className="max-h-96 overflow-y-auto divide-y divide-border">
          {history.data?.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div><p className="font-semibold">{money(item.amountCents)} · {item.payCurrency.toUpperCase()}</p>
              <p className="text-xs text-muted-foreground">{new Date(item.createdAt).toLocaleString()} · {labels[statusOf(item)] || "Processing payment"}</p></div>
            <Button variant="outline" size="sm" onClick={() => setSelectedId(item.id)}>View payment</Button>
          </li>)}
        </ul>
      </CardContent>
    </Card>
    <Dialog open={!!selectedId} onOpenChange={open => { if (!open) setSelectedId(null); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Top-up payment</DialogTitle><DialogDescription>{topup ? money(topup.amountCents) + " · " + topup.payCurrency.toUpperCase() : "Payment details"}</DialogDescription></DialogHeader>
        {detail.isLoading && <p>Loading payment…</p>}
        {detail.isError ? <Button variant="outline" onClick={() => detail.refetch()}>Retry loading payment</Button> : topup && <>
          <Badge variant="outline" className="w-fit">{labels[status] || "Processing payment"}</Badge>
          {status === "completed" && <p>Your account credit is ready.</p>}
          {status === "partially_paid" && <p>A partial payment was received. The invoice amount is the original total.</p>}
          {topup.payAmount != null && <div><p className="text-sm text-muted-foreground">Invoice amount</p>
            <div className="flex items-center justify-between gap-2"><span>{topup.payAmount} {topup.payCurrency.toUpperCase()}</span>
              {status === "waiting" && <Button size="icon" variant="ghost" aria-label="Copy invoice amount" onClick={() => copy(String(topup.payAmount))}><Copy className="h-4 w-4" /></Button>}</div></div>}
          {topup.payAddress && ["pending", "waiting", "partially_paid"].includes(status) && <div><p className="text-sm text-muted-foreground">Payment address</p>
            <div className="flex items-center gap-2"><code className="flex-1 break-all">{topup.payAddress}</code>
              <Button size="icon" variant="ghost" aria-label="Copy payment address" onClick={() => copy(topup.payAddress!)}><Copy className="h-4 w-4" /></Button></div></div>}
        </>}
      </DialogContent>
    </Dialog>
  </div>;
}
