import { useState } from "react";
import type { Order } from "@shared/schema";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { ShoppingCart, Clock, CheckCircle2, XCircle, Loader2, Copy, Search, Filter, RefreshCw, Trash2, WalletCards, ChevronDown, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { AdminPagination } from "@/components/admin/admin-pagination";

interface OrdersTableProps {
  orders: Order[];
  isLoading?: boolean;
}

const statusConfig: Record<string, { label: string; color: string; icon: React.ReactNode }> = {
  pending: { label: "Pending", color: "bg-yellow-500/20 text-yellow-400 border-yellow-500/30", icon: <Clock className="w-3 h-3" /> },
  confirming: { label: "Confirming", color: "bg-blue-500/20 text-blue-400 border-blue-500/30", icon: <Loader2 className="w-3 h-3 animate-spin" /> },
  partially_paid: { label: "Partially paid", color: "bg-orange-500/20 text-orange-400 border-orange-500/30", icon: <AlertCircle className="w-3 h-3" /> },
  completed: { label: "Completed", color: "bg-green-500/20 text-green-400 border-green-500/30", icon: <CheckCircle2 className="w-3 h-3" /> },
  failed: { label: "Failed", color: "bg-red-500/20 text-red-400 border-red-500/30", icon: <XCircle className="w-3 h-3" /> },
  fulfilling: { label: "Fulfilling", color: "bg-blue-500/20 text-blue-400 border-blue-500/30", icon: <Loader2 className="w-3 h-3 animate-spin" /> },
  fulfillment_failed: { label: "Fulfillment failed", color: "bg-red-500/20 text-red-400 border-red-500/30", icon: <XCircle className="w-3 h-3" /> },
  expired: { label: "Expired", color: "bg-gray-500/20 text-gray-400 border-gray-500/30", icon: <XCircle className="w-3 h-3" /> },
};

const MAX_MANUAL_DELIVERY_RETRIES = 3;

export function OrdersTableSkeleton() {
  return (
    <div className="space-y-3">
      {Array.from({ length: 5 }).map((_, i) => (
        <div
          key={i}
          className="flex items-center gap-4 p-4 bg-muted/50 rounded-md animate-pulse"
        >
          <div className="flex-1 space-y-2">
            <div className="h-4 bg-muted rounded w-1/3" />
            <div className="h-3 bg-muted rounded w-1/4" />
          </div>
          <div className="h-8 bg-muted rounded w-20" />
        </div>
      ))}
    </div>
  );
}

export function OrdersTable({ orders, isLoading }: OrdersTableProps) {
  const { toast } = useToast();
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [refundOrder, setRefundOrder] = useState<Order | null>(null);
  const [refundReason, setRefundReason] = useState("");
  const [retryOrder, setRetryOrder] = useState<Order | null>(null);
  const [page, setPage] = useState(1);
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const pageSize = 10;

  const syncMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/admin/orders/sync-status", {});
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      const updated = data.results?.filter((r: any) => r.previousStatus !== r.newStatus).length || 0;
      toast({
        title: "Sync Complete",
        description: `Synced ${data.synced} pending orders. ${updated} orders updated.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Sync Failed",
        description: error.message || "Failed to sync order statuses",
        variant: "destructive",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      return apiRequest("DELETE", `/api/orders/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      queryClient.invalidateQueries({ queryKey: ["/api/auth/orders"] });
      toast({
        title: "Order deleted",
        description: "The order has been permanently deleted",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to delete order",
        variant: "destructive",
      });
    },
  });
  const refundMutation = useMutation({
    mutationFn: async () => {
      if (!refundOrder || !refundReason.trim()) throw new Error("A refund reason is required");
      const res = await apiRequest("POST", `/api/admin/orders/${refundOrder.id}/refund-credit`, { reason: refundReason.trim() });
      return res.json();
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/orders"] }); queryClient.invalidateQueries({ queryKey: ["/api/admin/registered-users"] }); queryClient.invalidateQueries({ queryKey: ["/api/admin/credit-transactions"] }); toast({ title: "Refund issued", description: "The order total was returned as account credit." }); setRefundOrder(null); setRefundReason(""); },
    onError: (e: Error) => toast({ title: "Refund failed", description: e.message, variant: "destructive" }),
  });
  const retryDeliveryMutation = useMutation({
    mutationFn: async () => {
      if (!retryOrder) throw new Error("No order selected");
      const res = await apiRequest("POST", `/api/admin/orders/${retryOrder.orderId}/retry-delivery`, {});
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      toast({ title: "Delivery retry started", description: "The order has been queued for another bounded email delivery attempt." });
      setRetryOrder(null);
    },
    onError: (error: Error) => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      toast({ title: "Could not retry delivery", description: error.message, variant: "destructive" });
    },
  });

  const copyText = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    toast({
      title: `${label} copied`,
      description: `${label} copied to clipboard`,
    });
  };

  if (isLoading) {
    return <OrdersTableSkeleton />;
  }

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleDateString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const filteredOrders = orders.filter((order) => {
    const searchLower = searchQuery.toLowerCase();
    const matchesSearch = searchQuery === "" || 
      order.orderId.toLowerCase().includes(searchLower) ||
      (order.productName && order.productName.toLowerCase().includes(searchLower)) ||
      (order.email && order.email.toLowerCase().includes(searchLower)) ||
      (order.sentStock && order.sentStock.toLowerCase().includes(searchLower));
    
    const matchesStatus = statusFilter === "all" || order.status === statusFilter;
    
    return matchesSearch && matchesStatus;
  });

  const pageCount = Math.max(1, Math.ceil(filteredOrders.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const visibleOrders = filteredOrders.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            placeholder="Search orders by ID, product, email, or stock sent..."
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); setPage(1); setExpandedOrderId(null); }}
            className="pl-9"
            data-testid="input-search-orders"
          />
        </div>
        <div className="flex items-center gap-2">
          <Filter className="w-4 h-4 text-muted-foreground" />
          <Select value={statusFilter} onValueChange={(value) => { setStatusFilter(value); setPage(1); setExpandedOrderId(null); }}>
            <SelectTrigger className="w-[140px]" data-testid="select-filter-status">
              <SelectValue placeholder="Filter status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Status</SelectItem>
              <SelectItem value="pending">Pending</SelectItem>
              <SelectItem value="confirming">Confirming</SelectItem>
              <SelectItem value="partially_paid">Partially paid</SelectItem>
              <SelectItem value="completed">Completed</SelectItem>
               <SelectItem value="failed">Failed</SelectItem>
               <SelectItem value="fulfillment_failed">Fulfillment failed</SelectItem>
              <SelectItem value="expired">Expired</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => syncMutation.mutate()}
          disabled={syncMutation.isPending}
          data-testid="button-sync-orders"
        >
          {syncMutation.isPending ? (
            <Loader2 className="w-4 h-4 mr-2 animate-spin" />
          ) : (
            <RefreshCw className="w-4 h-4 mr-2" />
          )}
          Sync Status
        </Button>
      </div>

      {filteredOrders.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <ShoppingCart className="w-16 h-16 text-muted-foreground/30 mb-4" />
          <h3 className="text-lg font-medium text-foreground mb-2">
            {orders.length === 0 ? "No orders yet" : "No matching orders"}
          </h3>
          <p className="text-muted-foreground">
            {orders.length === 0 
              ? "Orders will appear here when customers make purchases"
              : "Try adjusting your search or filter criteria"
            }
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-3">
            {visibleOrders.map((order) => {
              const status = statusConfig[order.status] || statusConfig.pending;
              const canRefund = (order.status === "completed" || order.status === "finished") && !!(order as any).userId && !(order as any).refundedAt;
              const deliveryStatus = order.deliveryStatus || "pending";
              const canRetryDelivery =
                order.status === "fulfillment_failed" &&
                deliveryStatus === "exhausted" &&
                order.deliveryRetryCount < MAX_MANUAL_DELIVERY_RETRIES;
              return (
                <article key={order.id} className="min-w-0 overflow-hidden rounded-xl border border-card-border bg-card">
                  <div className="flex items-stretch gap-1 p-3 sm:p-4">
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-start justify-between gap-3 rounded-lg px-1 py-1 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => setExpandedOrderId((current) => current === order.id ? null : order.id)}
                      aria-expanded={expandedOrderId === order.id}
                      aria-controls={"order-details-" + order.id}
                    >
                      <span className="min-w-0">
                        <code className="block break-all font-mono text-xs font-medium text-primary">{order.orderId}</code>
                        <span className="mt-1 block text-xs text-muted-foreground">{formatDate(order.createdAt)}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <Badge className={[status.color, "gap-1 border text-xs"].join(" ")}>{status.icon}{status.label}</Badge>
                        <ChevronDown className={["h-4 w-4 text-muted-foreground transition-transform", expandedOrderId === order.id ? "rotate-180" : ""].join(" ")} />
                      </span>
                    </button>
                    <Button variant="ghost" size="icon" className="mt-0.5 h-7 w-7 shrink-0" onClick={() => copyText(order.orderId, "Order ID")} aria-label="Copy order ID" title="Copy order ID">
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>

                  {expandedOrderId === order.id && (
                    <div id={"order-details-" + order.id} className="flex min-w-0 flex-col gap-4 border-t px-4 pb-4 pt-4 sm:px-5 sm:pb-5">
                    <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
                      <div className="min-w-0">
                        <p className="break-words text-sm font-semibold text-foreground">{order.productName || "Unknown Product"}</p>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          <span>Qty {order.quantity}</span>
                          <span aria-hidden="true">·</span>
                          <span className="break-all">{order.email || "No email"}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 sm:flex-col sm:items-end">
                        <p className="font-bold tabular-nums text-foreground">${order.totalAmount.toFixed(2)}</p>
                        {order.payCurrency ? <Badge variant="outline" className="uppercase text-[10px]">{order.payCurrency}</Badge> : <span className="text-xs text-muted-foreground">No currency</span>}
                      </div>
                    </div>

                    <div className="flex min-w-0 flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
                      <span className="break-all">Customer IP: {order.ipAddress || "—"}</span>
                      <span>Country: {order.country || "—"}</span>
                    </div>

                    <div className="min-w-0 rounded-lg border bg-muted/20 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Delivery</span>
                        <Badge variant="outline" className={deliveryStatus === "exhausted" ? "border-red-500/40 text-red-400" : deliveryStatus === "sent" ? "border-green-500/40 text-green-400" : deliveryStatus === "sending" ? "border-blue-500/40 text-blue-400" : "text-muted-foreground"}>
                          {deliveryStatus === "exhausted" ? "Delivery exhausted" : deliveryStatus === "sent" ? "Delivery sent" : deliveryStatus === "sending" ? "Email sending" : deliveryStatus === "failed" ? "Delivery retrying" : "Delivery queued"}
                        </Badge>
                      </div>
                      <p className="mt-2 text-xs text-muted-foreground">
                        {order.deliveryAttempts} automatic attempt{order.deliveryAttempts === 1 ? "" : "s"}
                        {order.deliveryRetryCount > 0 ? ` · ${order.deliveryRetryCount}/${MAX_MANUAL_DELIVERY_RETRIES} manual reset${order.deliveryRetryCount === 1 ? "" : "s"}` : ""}
                      </p>
                      {order.deliveryLastError && <p className="mt-1 break-words text-xs text-red-400">{order.deliveryLastError}</p>}
                      {order.deliveryLastRetriedAt && <p className="mt-1 break-words text-xs text-muted-foreground">Last reset {formatDate(order.deliveryLastRetriedAt)}</p>}
                    </div>

                    <div className="min-w-0 rounded-lg border bg-muted/20 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Sent stock</span>
                        {order.sentStock && <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => copyText(order.sentStock!, "Stock")}><Copy className="h-3 w-3" />Copy</Button>}
                      </div>
                      {order.sentStock ? <code className="mt-1 block max-h-28 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-5 text-green-400">{order.sentStock}</code> : <p className="mt-1 text-xs text-muted-foreground">Not delivered yet.</p>}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 border-t pt-3">
                      {canRetryDelivery && (
                        <AlertDialog open={retryOrder?.id === order.id} onOpenChange={(open) => !open && setRetryOrder(null)}>
                          <AlertDialogTrigger asChild>
                            <Button variant="outline" size="sm" className="gap-1 border-red-500/40 text-red-400 hover:bg-red-500/10" onClick={() => setRetryOrder(order)} data-testid={`button-retry-delivery-${order.id}`}>
                              <RefreshCw className="h-3.5 w-3.5" />Retry delivery
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>Retry order delivery?</AlertDialogTitle>
                              <AlertDialogDescription>This resets the exhausted email delivery for order "{order.orderId}" and starts another bounded attempt window. It does not charge the customer or restore stock. The action will be recorded with your admin identity.</AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel data-testid="button-cancel-retry-delivery">Cancel</AlertDialogCancel>
                              <AlertDialogAction onClick={(e) => { e.preventDefault(); retryDeliveryMutation.mutate(); }} disabled={retryDeliveryMutation.isPending} data-testid="button-confirm-retry-delivery">{retryDeliveryMutation.isPending ? "Starting…" : "Start retry"}</AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      )}
                      {order.status === "fulfillment_failed" && deliveryStatus === "exhausted" && !canRetryDelivery && <span className="text-xs text-muted-foreground">Manual retry limit reached</span>}
                      {canRefund && <Button variant="outline" size="sm" className="gap-1" onClick={() => { setRefundOrder(order); setRefundReason(""); }} data-testid={`button-refund-credit-${order.id}`}><WalletCards className="h-3.5 w-3.5" />Refund</Button>}
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button variant="ghost" size="icon" className="ml-auto h-8 w-8 text-destructive" aria-label="Delete order" title="Delete order" data-testid={`button-delete-order-${order.id}`}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Delete Order</AlertDialogTitle>
                            <AlertDialogDescription>Are you sure you want to delete order "{order.orderId}"? This will permanently remove it from the database and cannot be undone.</AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel data-testid="button-cancel-delete-order">Cancel</AlertDialogCancel>
                            <AlertDialogAction onClick={() => deleteMutation.mutate(order.id)} disabled={deleteMutation.isPending} className="bg-destructive text-destructive-foreground" data-testid="button-confirm-delete-order">{deleteMutation.isPending ? "Deleting..." : "Delete"}</AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
          <AdminPagination page={currentPage} pageSize={pageSize} total={filteredOrders.length} label="orders" onPageChange={(nextPage) => { setPage(nextPage); setExpandedOrderId(null); }} />
        </div>
      )}
      <AlertDialog open={!!refundOrder} onOpenChange={(open) => !open && setRefundOrder(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Refund to account credit</AlertDialogTitle><AlertDialogDescription>This returns {refundOrder ? `$${refundOrder.totalAmount.toFixed(2)}` : ""} to the customer’s account balance. Product credentials are not restored. Enter a reason for the audit log.</AlertDialogDescription></AlertDialogHeader>
          <Input placeholder="Refund reason (required)" value={refundReason} onChange={e => setRefundReason(e.target.value)} data-testid="input-refund-reason" />
          <AlertDialogFooter><AlertDialogCancel data-testid="button-cancel-refund">Cancel</AlertDialogCancel><AlertDialogAction onClick={(e) => { e.preventDefault(); refundMutation.mutate(); }} disabled={refundMutation.isPending || !refundReason.trim()} data-testid="button-confirm-refund">{refundMutation.isPending ? "Issuing…" : "Confirm refund"}</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
