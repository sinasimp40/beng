import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, ReceiptText } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/lib/auth";
import { AdminPagination } from "@/components/admin/admin-pagination";

type CreditTransaction = { id: string; [key: string]: any };
type TelegramTopupEvent = {
  id: string;
  eventStatus: string;
  gatewayStatus: string | null;
  deliveryStatus: string;
  deliveryAttempts: number;
  deliveryLastError: string | null;
  sentAt: string | null;
  createdAt: string;
};
type CreditTopupActivity = {
  id: string;
  userEmail: string;
  amountCents: number;
  status: string;
  paymentId: string | null;
  payCurrency: string;
  payAmount: number | null;
  gatewayStatus: string | null;
  createdAt: string;
  completedAt: string | null;
  updatedAt: string;
  telegramEvents: TelegramTopupEvent[];
};

const money = (cents: number) => `$${(Math.abs(cents) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const statusLabel = (value: string) => value.replaceAll("_", " ");
const eventLabels: Record<string, string> = {
  pending: "Payment created",
  confirming: "Confirming",
  partially_paid: "Partially paid",
  completed: "Completed",
  failed: "Failed",
  expired: "Expired",
  refunded: "Refunded",
};

export function CreditLogs() {
  const { token } = useAuth();
  const [search, setSearch] = useState("");
  const [type, setType] = useState("all");
  const [status, setStatus] = useState("all");
  const [page, setPage] = useState(1);
  const [topupSearch, setTopupSearch] = useState("");
  const [topupStatus, setTopupStatus] = useState("all");
  const [deliveryStatus, setDeliveryStatus] = useState("all");
  const [topupPage, setTopupPage] = useState(1);
  const pageSize = 10;

  const { data: transactions = [], isLoading: transactionsLoading, isError: transactionsError } = useQuery<CreditTransaction[]>({
    queryKey: ["/api/admin/credit-transactions"],
    enabled: !!token,
    refetchInterval: 10000,
  });
  const { data: topups = [], isLoading: topupsLoading, isError: topupsError } = useQuery<CreditTopupActivity[]>({
    queryKey: ["/api/admin/credit-topups"],
    enabled: !!token,
    refetchInterval: 10000,
  });

  const ledgerRows = useMemo(() => transactions.filter(tx => {
    const haystack = [tx.userEmail, tx.actorEmail, tx.reason, tx.orderId, tx.topupId, tx.type].filter(Boolean).join(" ").toLowerCase();
    return (!search || haystack.includes(search.toLowerCase()))
      && (type === "all" || tx.type === type)
      && (status === "all" || tx.status === status);
  }), [transactions, search, type, status]);
  const ledgerTypes = Array.from(new Set(transactions.map(tx => tx.type).filter(Boolean)));
  const ledgerPageCount = Math.max(1, Math.ceil(ledgerRows.length / pageSize));
  const currentLedgerPage = Math.min(page, ledgerPageCount);
  const visibleLedgerRows = ledgerRows.slice((currentLedgerPage - 1) * pageSize, currentLedgerPage * pageSize);

  const topupRows = useMemo(() => topups.filter(topup => {
    const eventText = topup.telegramEvents.map(event => [event.eventStatus, event.gatewayStatus, event.deliveryStatus, event.deliveryLastError].filter(Boolean).join(" ")).join(" ");
    const haystack = [topup.userEmail, topup.id, topup.paymentId, topup.payCurrency, topup.status, topup.gatewayStatus, eventText].filter(Boolean).join(" ").toLowerCase();
    const matchesDelivery = deliveryStatus === "all"
      || (deliveryStatus === "missing"
        ? topup.telegramEvents.length === 0
        : topup.telegramEvents.some(event => event.deliveryStatus === deliveryStatus));
    return (!topupSearch || haystack.includes(topupSearch.toLowerCase()))
      && (topupStatus === "all" || topup.status === topupStatus)
      && matchesDelivery;
  }), [topups, topupSearch, topupStatus, deliveryStatus]);
  const topupPageCount = Math.max(1, Math.ceil(topupRows.length / pageSize));
  const currentTopupPage = Math.min(topupPage, topupPageCount);
  const visibleTopups = topupRows.slice((currentTopupPage - 1) * pageSize, currentTopupPage * pageSize);

  return <Tabs defaultValue="ledger" className="space-y-4">
    <TabsList className="grid w-full grid-cols-2 sm:w-auto sm:inline-grid">
      <TabsTrigger value="ledger">Credit ledger</TabsTrigger>
      <TabsTrigger value="topups">Top-up activity</TabsTrigger>
    </TabsList>

    <TabsContent value="ledger">
      <Card>
        <CardContent className="space-y-4 p-4">
          <p className="text-sm text-muted-foreground">Balance-changing transactions for all users. Gateway and Telegram top-up statuses are shown in Top-up activity.</p>
          <div className="flex flex-col gap-3 lg:flex-row">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input className="pl-9" placeholder="Search user, order, actor, reason…" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} data-testid="input-search-credit-logs" />
            </div>
            <Select value={type} onValueChange={value => { setType(value); setPage(1); }}>
              <SelectTrigger className="lg:w-48" data-testid="select-credit-type"><SelectValue placeholder="All types" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All types</SelectItem>
                {ledgerTypes.map(item => <SelectItem value={item} key={item}>{statusLabel(item)}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={status} onValueChange={value => { setStatus(value); setPage(1); }}>
              <SelectTrigger className="lg:w-40" data-testid="select-credit-status"><SelectValue placeholder="All statuses" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="completed">Completed</SelectItem>
                <SelectItem value="pending">Pending</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left text-muted-foreground"><th className="p-3">Time</th><th className="p-3">User</th><th className="p-3">Change</th><th className="p-3">Balance after</th><th className="p-3">Actor / reason</th><th className="p-3">Relation</th><th className="p-3">Credit email</th></tr></thead>
              <tbody>
                {transactionsLoading ? <tr><td colSpan={7} className="p-8 text-center text-muted-foreground">Loading credit ledger…</td></tr>
                  : transactionsError ? <tr><td colSpan={7} className="p-8 text-center text-destructive">Could not load credit ledger.</td></tr>
                  : ledgerRows.length === 0 ? <tr><td colSpan={7} className="p-10 text-center text-muted-foreground"><ReceiptText className="mx-auto mb-2 h-8 w-8 opacity-40" />No matching credit transactions.</td></tr>
                    : visibleLedgerRows.map(tx => <tr key={tx.id} className="border-b border-border/60 last:border-0 hover:bg-muted/30">
                      <td className="whitespace-nowrap p-3 text-muted-foreground">{new Date(tx.createdAt).toLocaleString()}</td>
                      <td className="p-3"><div className="font-medium">{tx.userEmail || tx.userId}</div><div className="text-xs text-muted-foreground">{statusLabel(tx.type)}</div></td>
                      <td className={`whitespace-nowrap p-3 font-semibold ${tx.amountCents >= 0 ? "text-green-500" : "text-destructive"}`}>{tx.amountCents >= 0 ? "+" : "−"}{money(tx.amountCents)}</td>
                      <td className="p-3 tabular-nums">{money(tx.balanceAfterCents)}</td>
                      <td className="max-w-[230px] p-3"><div>{tx.actorEmail || "System"}</div><div className="truncate text-xs text-muted-foreground">{tx.reason || "—"}</div></td>
                      <td className="p-3 text-xs">{tx.orderId ? `Order ${tx.orderId}` : tx.topupId ? `Top-up ${tx.topupId}` : "—"}</td>
                      <td className="p-3"><Badge variant="outline">{tx.notificationStatus || "not sent"}</Badge></td>
                    </tr>)}
              </tbody>
            </table>
          </div>
          <AdminPagination page={currentLedgerPage} pageSize={pageSize} total={ledgerRows.length} label="transactions" onPageChange={setPage} />
        </CardContent>
      </Card>
    </TabsContent>

    <TabsContent value="topups">
      <Card>
        <CardContent className="space-y-4 p-4">
          <p className="text-sm text-muted-foreground">All users’ top-up attempts, gateway states, and each queued Telegram status notification. This list refreshes automatically.</p>
          <div className="flex flex-col gap-3 lg:flex-row">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input className="pl-9" placeholder="Search email, top-up ID, payment ID…" value={topupSearch} onChange={event => { setTopupSearch(event.target.value); setTopupPage(1); }} data-testid="input-search-credit-topups" />
            </div>
            <Select value={topupStatus} onValueChange={value => { setTopupStatus(value); setTopupPage(1); }}>
              <SelectTrigger className="lg:w-44"><SelectValue placeholder="All top-up statuses" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All top-up statuses</SelectItem>
                {["creating", "pending", "completed", "failed", "expired", "refunded"].map(item => <SelectItem value={item} key={item}>{statusLabel(item)}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={deliveryStatus} onValueChange={value => { setDeliveryStatus(value); setTopupPage(1); }}>
              <SelectTrigger className="lg:w-48"><SelectValue placeholder="All Telegram deliveries" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Telegram deliveries</SelectItem>
                {["pending", "sending", "sent", "failed", "exhausted"].map(item => <SelectItem value={item} key={item}>{statusLabel(item)}</SelectItem>)}
                <SelectItem value="missing">No event recorded</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1050px] text-sm">
              <thead><tr className="border-b text-left text-muted-foreground"><th className="p-3">Created</th><th className="p-3">Customer / top-up ID</th><th className="p-3">Amount</th><th className="p-3">Payment</th><th className="p-3">Top-up status</th><th className="p-3">Telegram status history</th></tr></thead>
              <tbody>
                {topupsLoading ? <tr><td colSpan={6} className="p-8 text-center text-muted-foreground">Loading top-up activity…</td></tr>
                  : topupsError ? <tr><td colSpan={6} className="p-8 text-center text-destructive">Could not load top-up activity.</td></tr>
                  : topupRows.length === 0 ? <tr><td colSpan={6} className="p-10 text-center text-muted-foreground"><ReceiptText className="mx-auto mb-2 h-8 w-8 opacity-40" />No matching top-ups.</td></tr>
                    : visibleTopups.map(topup => <tr key={topup.id} className="border-b border-border/60 align-top last:border-0 hover:bg-muted/30">
                      <td className="whitespace-nowrap p-3 text-muted-foreground">{new Date(topup.createdAt).toLocaleString()}{topup.completedAt && <div className="mt-1 text-xs">Completed {new Date(topup.completedAt).toLocaleString()}</div>}</td>
                      <td className="p-3"><div className="font-medium">{topup.userEmail}</div><div className="max-w-[230px] break-all font-mono text-xs text-muted-foreground" title={topup.id}>{topup.id}</div></td>
                      <td className="whitespace-nowrap p-3 font-semibold">{money(topup.amountCents)} <span className="text-xs font-normal text-muted-foreground">USD</span></td>
                      <td className="p-3"><div>{topup.payCurrency.toUpperCase()}</div><div className="max-w-[170px] break-all font-mono text-xs text-muted-foreground" title={topup.paymentId || undefined}>{topup.paymentId || "No payment ID"}</div>{topup.payAmount != null && <div className="mt-1 text-xs text-muted-foreground">Gateway amount: {topup.payAmount}</div>}</td>
                      <td className="p-3"><Badge variant="outline" className="capitalize">{statusLabel(topup.status)}</Badge><div className="mt-1 max-w-[180px] break-words text-xs text-muted-foreground">Gateway: {topup.gatewayStatus || "—"}</div></td>
                      <td className="min-w-[300px] space-y-2 p-3">
                        {topup.telegramEvents.length === 0 ? <div><Badge variant="destructive">No event recorded</Badge><p className="mt-1 text-xs text-muted-foreground">This top-up has no Telegram status event in the outbox.</p></div>
                          : topup.telegramEvents.map(event => <div key={event.id} className="rounded-md border border-border/60 p-2">
                            <div className="flex flex-wrap items-center gap-1.5"><Badge variant="outline" className="capitalize">{eventLabels[event.eventStatus] || statusLabel(event.eventStatus)}</Badge><Badge variant={event.deliveryStatus === "sent" ? "secondary" : "outline"} className="capitalize">{statusLabel(event.deliveryStatus)}</Badge><span className="text-xs text-muted-foreground">{event.deliveryAttempts} attempt{event.deliveryAttempts === 1 ? "" : "s"}</span></div>
                            {event.gatewayStatus && <div className="mt-1 text-xs text-muted-foreground">Gateway: {event.gatewayStatus}</div>}
                            {event.deliveryLastError && <div className="mt-1 break-words text-xs text-destructive">{event.deliveryLastError}</div>}
                            {event.sentAt && <div className="mt-1 text-xs text-muted-foreground">Sent {new Date(event.sentAt).toLocaleString()}</div>}
                          </div>)}
                      </td>
                    </tr>)}
              </tbody>
            </table>
          </div>
          <AdminPagination page={currentTopupPage} pageSize={pageSize} total={topupRows.length} label="top-ups" onPageChange={setTopupPage} />
        </CardContent>
      </Card>
    </TabsContent>
  </Tabs>;
}
