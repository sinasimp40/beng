import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import QRCode from "react-qr-code";
import { paymentDialogClass, PaymentSuccessHeader } from "./payment-receipt";
import { Search, Filter, ChevronRight, CheckCircle2 } from "lucide-react";
import { ArrowDownLeft, Copy, Loader2, ShieldCheck, WalletCards } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { AdminPagination as HistoryPagination } from "@/components/admin/admin-pagination";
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
function badgeColor(status: string) {
  if (status === "completed") return "bg-green-500/20 text-green-400 border-green-500/30";
  if (["failed", "expired", "refunded"].includes(status)) return "bg-red-500/20 text-red-400 border-red-500/30";
  if (status === "partially_paid") return "bg-orange-500/20 text-orange-400 border-orange-500/30";
  if (["creating", "waiting", "pending"].includes(status)) return "bg-yellow-500/20 text-yellow-400 border-yellow-500/30";
  return "bg-blue-500/20 text-blue-400 border-blue-500/30";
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
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const items = history.data ?? [];
  const filtered = items.filter(item => (filter === "all" || statusOf(item) === filter) &&
    ("CREDIT-" + item.id + " " + item.payCurrency + " " + money(item.amountCents)).toLowerCase().includes(search.trim().toLowerCase()));
  const [requestedPage, setPage] = useState(1);
  const pageSize = 10;
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(filtered.length / pageSize)));
  const visibleItems = filtered.slice((page - 1) * pageSize, page * pageSize);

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
    <Card className="col-span-full border-primary/20">
      <CardHeader className="flex flex-col gap-4 pb-4">
        <div className="flex items-center gap-2"><WalletCards className="w-5 h-5 text-primary" /><CardTitle>Top-up History</CardTitle><Badge variant="outline" className="ml-auto">{filtered.length} of {items.length}</Badge></div>
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1"><Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" /><Input aria-label="Search top-ups" placeholder="Search by top-up ID, amount or currency..." className="pl-9" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} /></div>
          <Select value={filter} onValueChange={value => { setFilter(value); setPage(1); }}><SelectTrigger aria-label="Filter top-up status" className="w-full sm:w-[180px]"><Filter className="w-4 h-4 mr-2" /><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All Status</SelectItem>{Object.entries(labels).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent></Select>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {history.isLoading && <p>Loading top-ups…</p>}
        {history.isError && <Button variant="outline" onClick={() => history.refetch()}>Retry loading top-ups</Button>}
        {history.data && !filtered.length && <p className="text-center py-8 text-muted-foreground">{items.length ? "No matching top-ups" : "No top-ups yet"}</p>}
        {visibleItems.map(item => <button key={item.id} type="button" onClick={() => setSelectedId(item.id)} className="group w-full text-left p-4 rounded-md bg-muted/50 border border-border hover:border-primary/30 hover:bg-muted/80 transition-colors">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3"><span className="shrink-0 w-10 h-10 rounded-md bg-primary/10 flex items-center justify-center"><WalletCards className="w-5 h-5 text-primary" /></span>
              <div className="min-w-0"><p className="font-medium">Account credit top-up · {item.payCurrency.toUpperCase()}</p><p className="text-sm text-muted-foreground break-all">CREDIT-{item.id}</p><p className="text-sm text-muted-foreground">{new Date(item.createdAt).toLocaleDateString()} at {new Date(item.createdAt).toLocaleTimeString()}</p></div>
            </div>
            <div className="flex items-center gap-3"><div className="flex flex-col sm:items-end gap-2"><Badge className={badgeColor(statusOf(item))}>{labels[statusOf(item)] || "Processing payment"}</Badge><span className="font-semibold text-primary">{money(item.amountCents)}</span></div><ChevronRight className="hidden sm:block w-4 h-4 text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" /></div>
          </div>
        </button>)}
        <HistoryPagination page={page} pageSize={pageSize} total={filtered.length} onPageChange={setPage} label="top-ups" />
      </CardContent>
    </Card>
    <Dialog open={!!selectedId} onOpenChange={open => { if (!open) setSelectedId(null); }}>
      <DialogContent className={paymentDialogClass}>
        <DialogTitle className="sr-only">Account credit top-up</DialogTitle><DialogDescription className="sr-only">Payment details for the selected top-up</DialogDescription>
        {detail.isLoading && <p className="p-8 text-center">Loading payment…</p>}
        {detail.isError ? <div className="p-8"><Button variant="outline" onClick={() => detail.refetch()}>Retry loading payment</Button></div> : topup && <div className={status === "completed" ? "p-6 sm:p-8 space-y-6 text-center" : "p-5 sm:p-6 space-y-5"}>
          {status === "completed" ? <PaymentSuccessHeader description="Your account credit has been added" /> : <div className="flex items-center gap-3 pr-6">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-primary/30 bg-primary/10"><WalletCards className="w-5 h-5 text-primary" /></span>
            <div className="min-w-0"><h3 className="text-lg font-semibold">{status === "waiting" || status === "pending" ? "Send " + (PAYMENT_CURRENCIES.find(c => c.id === topup.payCurrency)?.name ?? topup.payCurrency.toUpperCase()) : labels[status] || "Processing payment"}</h3><p className="font-mono text-xs text-muted-foreground break-all">CREDIT-{topup.id}</p></div>
          </div>}
          {status === "completed" ? <dl className="space-y-3 rounded-xl border border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-900/50 p-5 text-left text-sm">
            <div className="flex justify-between gap-3 border-b pb-3"><dt className="shrink-0 text-gray-500">Top-up ID</dt><dd className="font-mono text-primary text-xs break-all text-right">CREDIT-{topup.id}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-gray-500">Payment network</dt><dd>{topup.payCurrency.toUpperCase()}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-gray-500">Credit added</dt><dd className="text-primary font-semibold">{money(topup.amountCents)}</dd></div>
          </dl> : <>
            <div className="flex flex-col sm:flex-row items-center gap-5">
              {topup.payAddress && ["pending", "waiting", "partially_paid"].includes(status) && <div className="text-center"><div className="rounded-xl bg-white p-3 shadow-md"><QRCode size={130} level="M" value={topup.payAddress} /></div><p className="mt-2 text-[10px] text-muted-foreground">Scan wallet address</p></div>}
              <div className="min-w-0 flex-1 space-y-3"><p className="text-xs uppercase tracking-wider text-gray-500">Invoice amount</p><div className="flex items-center gap-2 flex-wrap">
                {topup.payAmount != null && <><strong className="text-2xl tracking-tight">{topup.payAmount}</strong><span className="font-medium text-primary">{topup.payCurrency.toUpperCase()}</span>{["pending", "waiting"].includes(status) && <Button size="icon" variant="ghost" aria-label="Copy amount" onClick={() => copy(String(topup.payAmount))}><Copy className="w-4 h-4" /></Button>}</>}
                </div><p className="text-sm text-muted-foreground">{money(topup.amountCents)} USD</p><Badge className={badgeColor(status)}>{labels[status] || "Processing payment"}</Badge></div>
            </div>
            {status === "partially_paid" && <p className="rounded-lg border border-orange-500/30 bg-orange-500/10 p-3 text-sm">Partial payment received. The invoice shows the original total.</p>}
            {topup.payAddress && ["pending", "waiting", "partially_paid"].includes(status) && <div><div className="flex items-center justify-between"><span className="text-xs uppercase tracking-wider text-gray-500">Wallet address</span><Button size="sm" variant="ghost" className="gap-1 text-primary" onClick={() => copy(topup.payAddress!)}><Copy className="w-3 h-3" />Copy</Button></div><code className="block rounded-lg border bg-muted/50 p-3 text-xs break-all">{topup.payAddress}</code></div>}
          </>}
          <Button className="w-full h-11 font-semibold" onClick={() => setSelectedId(null)}><CheckCircle2 className="mr-2 w-4 h-4" />Done</Button>
        </div>}
      </DialogContent>
    </Dialog>
  </div>;
}
