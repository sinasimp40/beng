export interface DeliveryOrder {
  orderId: string;
  status: string;
  sentStock?: string | null;
  deliveryStatus?: string;
  refundedAt?: string | null;
}

export function deliveredStock(order?: DeliveryOrder | null) {
  if (!order || order.refundedAt || order.status === "refunded") return null;
  return order.sentStock?.trim() ? order.sentStock : null;
}

// Payment can finish before the next 30-second fulfillment pass. Only read the
// existing receipt, with one request at a time, until delivery or modal cleanup.
export function watchOrderDelivery(
  orderId: string,
  headers: HeadersInit,
  onStock: (stock: string) => void,
  onUnavailable: () => void,
) {
  let stopped = false;
  let controller: AbortController;
  let timer: ReturnType<typeof setTimeout>;
  let delay = 2000;

  async function check() {
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch("/api/orders/" + encodeURIComponent(orderId), {
        headers,
        cache: "no-store",
        signal: controller.signal,
      });
      if (stopped) return;
      if ([401, 403, 404].includes(response.status)) return onUnavailable();
      if (response.ok) {
        const data = await response.json();
        if (stopped) return;
        const order: DeliveryOrder = data.order ?? data;
        if (order.orderId !== orderId || order.refundedAt ||
            ["refunded", "expired", "failed"].includes(order.status)) return onUnavailable();
        const stock = deliveredStock(order);
        if (stock) return onStock(stock);
        if (order.deliveryStatus === "exhausted") return onUnavailable();
      }
    } catch {
      // Temporary connection errors should not end the delivery check.
    } finally {
      clearTimeout(timeout);
    }
    if (stopped) return;
    timer = setTimeout(check, delay);
    delay = Math.min(delay + 1000, 10000);
  }

  void check();
  return () => {
    stopped = true;
    controller.abort();
    clearTimeout(timer);
  };
}
