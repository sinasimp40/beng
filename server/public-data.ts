import type { Order, OrderItem, Product, ProductWithVariants } from "@shared/schema";

export function isStorefrontProduct(product: Product): boolean {
  return product.enabled === 1 && !(["mirai", "vietcod"].includes(String(product.fulfillmentProvider)) && product.providerAvailable === 0);
}

export function publicText(value: string): string;
export function publicText(value: string | null | undefined): string | null | undefined;
export function publicText(value: string | null | undefined): string | null | undefined {
  if (!value) return value;
  return value
    .replace(/(?:https?:\/\/|\/\/)?\b(?:[a-z0-9-]+\.)*(?:vietcod\.com|miraiapi\.com|miraisub\.tech)\b(?:[/?#][^\s<>"']*)?/gi, "the BuyBit API gateway")
    .replace(/\b(?:vietcode?|mirai\s*(?:api|sub))\b/gi, "BuyBit");
}

// Enumerate public fields so new inventory/provider columns stay private by default.
export function toPublicProduct(product: ProductWithVariants): Record<string, unknown> {
  return {
    id: product.id, name: publicText(product.name), description: publicText(product.description),
    price: product.price, category: publicText(product.category), stock: product.stock,
    imageUrl: product.imageUrl, countries: product.countries, enabled: product.enabled,
    isHot: product.isHot, parentId: product.parentId, variantGroupTitle: publicText(product.variantGroupTitle),
    ...(product.variants?.length ? { variants: product.variants.filter(isStorefrontProduct).map(toPublicProduct) } : {}),
  };
}

export function toAdminProduct(product: ProductWithVariants): Record<string, unknown> {
  const accessProvider = product.fulfillmentProvider === "mirai"
    ? "token-access"
    : product.fulfillmentProvider === "vietcod"
      ? "unlimited-access"
      : product.fulfillmentProvider;
  return {
    ...product,
    fulfillmentProvider: accessProvider,
    ...(product.variants?.length ? { variants: product.variants.map(toAdminProduct) } : {}),
  };
}

export function fromAdminProductInput<T extends { fulfillmentProvider?: string | null }>(product: T): T {
  const fulfillmentProvider = product.fulfillmentProvider === "token-access"
    ? "mirai"
    : product.fulfillmentProvider === "unlimited-access"
      ? "vietcod"
      : product.fulfillmentProvider;
  return { ...product, fulfillmentProvider };
}

export function toCustomerOrder(order: Order, items?: OrderItem[]) {
  return {
    id: order.id, orderId: order.orderId, productId: order.productId,
    productName: publicText(order.productName), quantity: order.quantity, totalAmount: order.totalAmount,
    status: order.status, email: order.email, createdAt: order.createdAt,
    paymentId: order.paymentId, payAddress: order.payAddress, payCurrency: order.payCurrency,
    payAmount: order.payAmount, paymentMethod: order.paymentMethod, sentStock: order.sentStock,
    deliveryStatus: order.deliveryStatus, refundedAt: order.refundedAt,
    ...(items ? { items: items.map(item => ({
      id: item.id, productId: item.productId, productName: publicText(item.productName),
      quantity: item.quantity, unitPrice: item.unitPrice, fulfillmentStatus: item.fulfillmentStatus,
      fulfilledStock: item.fulfilledStock,
    })) } : {}),
  };
}

// Payment providers and internal callers can attach extra fields (including an
// entire fulfilled order). These must never enter the payment status stream.
export function toCustomerPaymentStatus(status: Record<string, unknown>) {
  const result: Record<string, string | number> = {};
  for (const field of ["payment_id", "payment_status", "pay_address", "pay_amount", "pay_currency", "price_amount", "price_currency", "actually_paid", "outcome_amount", "outcome_currency", "order_id"]) {
    const value = status[field];
    if (typeof value === "string" || typeof value === "number") result[field] = value;
  }
  return result;
}
