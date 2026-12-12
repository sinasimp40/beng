import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sendOrderNotification } from "./telegramService";
import type { Order } from "@shared/schema";

describe("Telegram order payment labels", () => {
  it("never includes delivered credentials in Telegram order notifications", async () => {
    const originalFetch = globalThis.fetch;
    let message = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      message = JSON.parse(String(init?.body)).text;
      return { ok: true, json: async () => ({ ok: true }) } as Response;
    }) as typeof fetch;

    try {
      const result = await sendOrderNotification("test-token", "test-chat", {
        orderId: "ORDER-KEY-TEST",
        productName: "API access",
        quantity: 1,
        totalAmount: 1.53,
        status: "completed",
        email: "customer@example.test",
        sentStock: "sk-secret-customer-api-key",
      } as Order, true);

      assert.equal(result.success, true);
      assert.match(message, /Digital delivery completed/);
      assert.doesNotMatch(message, /sk-secret-customer-api-key/);
      assert.doesNotMatch(message, /DELIVERED STOCK/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("identifies account-credit purchases and does not mislabel a stale currency as crypto", async () => {
    const originalFetch = globalThis.fetch;
    let message = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      message = JSON.parse(String(init?.body)).text;
      return { ok: true, json: async () => ({ ok: true }) } as Response;
    }) as typeof fetch;

    try {
      const order = {
        id: "credit-order-id",
        orderId: "ORDER-CREDIT-TEST",
        productName: "Test product",
        quantity: 1,
        totalAmount: 1.53,
        status: "completed",
        paymentMethod: "credit",
        payCurrency: "eth",
      } as Order;
      const result = await sendOrderNotification("test-token", "test-chat", order, true);

      assert.equal(result.success, true);
      assert.match(message, /Payment: Account credit/);
      assert.doesNotMatch(message, /Crypto: ETH/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the crypto label for a crypto-paid order", async () => {
    const originalFetch = globalThis.fetch;
    let message = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      message = JSON.parse(String(init?.body)).text;
      return { ok: true, json: async () => ({ ok: true }) } as Response;
    }) as typeof fetch;

    try {
      const order = {
        id: "crypto-order-id",
        orderId: "ORDER-CRYPTO-TEST",
        productName: "Test product",
        quantity: 1,
        totalAmount: 1.53,
        status: "completed",
        paymentMethod: "crypto",
        payCurrency: "eth",
      } as Order;
      const result = await sendOrderNotification("test-token", "test-chat", order, true);

      assert.equal(result.success, true);
      assert.match(message, /Crypto: ETH/);
      assert.doesNotMatch(message, /Payment: Account credit/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
