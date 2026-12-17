import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import express from "express";
import { WebSocket } from "ws";
import type { Order, OrderItem, Product, User } from "@shared/schema";
import { createPaymentAccessToken, verifyPaymentAccessToken } from "./payment-access";
import { isTrustedProxy, visitorTracking, sanitizeTracking, adminTrackingPredicate } from "./visitor-tracking";

// Never connect to a real database, gateway, mail server, or Telegram channel.
process.env.DATABASE_URL = "postgresql://security-test:security-test@127.0.0.1:1/security-test";
process.env.ENCRYPTION_KEY = "11".repeat(32);
const { registerRoutes, stopOrderPolling } = await import("./routes");
const { storage } = await import("./storage");
const { db, pool } = await import("./db");
const { exportDatabase, importDatabase } = await import("./services/databaseBackupService");
const { getTableName } = await import("drizzle-orm");
const { nowPaymentsService } = await import("./nowpayments");
const { emailService } = await import("./email");
const { hashPassword } = await import("./auth");
const { accessGatewayLimiter, accessGatewayRateLimitKey, apiLimiter, apiRateLimitKey, authLimiter, globalLimiter, imageUploadLimiter, imageUploadRateLimitKey, isAccessGatewayRequest, isApiRateLimitExempt, isImageUploadRequest, sharedRateLimitSkipsImageUpload, paymentLimiter } = await import("./security");
const { sendOrderNotification } = await import("./services/telegramService");

const people = new Map<string, User>();
const inventory = new Map<string, Product>();
const orderRows = new Map<string, Order>();
const itemRows = new Map<string, OrderItem[]>();
const sockets = new Set<WebSocket>();
const password = "Security-test-password-123";
let passwordHash: string;
let server: Server;
let app: express.Express;
let baseUrl: string;
let gatewayCalls = 0;
let stockClaims = 0;
let statusOverride: Record<string, unknown> = {};
const nativeFetch = globalThis.fetch;
const clone = <T>(value: T): T => structuredClone(value);

async function request(path: string, options: { method?: string; token?: string; body?: unknown; receipt?: string; headers?: Record<string, string> } = {}) {
  const response = await fetch(baseUrl + path, {
    method: options.method || "GET",
    headers: {
      ...(baseUrl ? { Origin: baseUrl } : {}),
      ...options.headers,
      ...(options.token ? { Authorization: "Bearer " + options.token } : {}),
      ...(options.receipt ? { "X-Payment-Access-Token": options.receipt } : {}),
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const body = await response.json();
  return { response, body };
}

async function login(email = "customer@example.test") {
  const result = await request("/api/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  return result.body.token as string;
}

async function checkout(token?: string, email = "customer@example.test") {
  const orderId = "ORDER-security-" + randomUUID();
  const result = await request("/api/payments/create", { method: "POST", token, body: {
    currency: "btc", orderId, email, productId: "parent", quantity: 1,
    amount: 0.01, status: "completed", userId: "forged-admin-id", sentStock: "forged-stock",
  } });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  return { ...result, orderId, paymentId: result.body.payment_id as string, receipt: result.body.paymentAccessToken as string | undefined };
}

function socketMessage(ws: WebSocket): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off("message", onMessage); reject(new Error("No expected WebSocket message")); }, 2500);
    const onMessage = (message: Buffer) => { clearTimeout(timer); resolve(JSON.parse(message.toString())); };
    ws.once("message", onMessage);
  });
}
function socketClosed(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Private socket was not closed")), 2500);
    ws.once("close", code => { clearTimeout(timer); resolve(code); });
  });
}
async function connect(path: string, token?: string): Promise<WebSocket> {
  const ws = new WebSocket(baseUrl.replace("http:", "ws:") + path, token ? [token] : []);
  sockets.add(ws);
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  return ws;
}
async function rejectsSocket(path: string, token?: string) {
  const ws = new WebSocket(baseUrl.replace("http:", "ws:") + path, token ? [token] : []);
  sockets.add(ws);
  const status = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Unauthorized upgrade did not finish")), 2500);
    ws.on("error", () => {});
    ws.once("unexpected-response", (_req, response) => { clearTimeout(timer); response.resume(); resolve(response.statusCode!); ws.terminate(); });
    ws.once("open", () => { clearTimeout(timer); reject(new Error("Unauthorized socket opened")); ws.terminate(); });
  });
  assert.equal(status, 401);
}

before(async () => {
  passwordHash = await hashPassword(password);
  // These route tests use in-memory orders and no database. Supply the same
  // empty block list to the API middleware and the checkout transaction.
  const securityDb = {
    select: () => ({ from: () => ({ where: async () => [{ value: JSON.stringify({ enabled: false }) }] }) }),
    execute: async () => ({ rows: [] }),
  };
  mock.method(db, "select", securityDb.select as any);
  mock.method(db, "transaction", (async (run: Function) => run(securityDb)) as any);
  mock.method(pool, "query", () => { throw new Error("Security tests must not query a real database"); });
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith(baseUrl + "/")) return nativeFetch(input, init);
    throw new Error("Security tests must not call external services");
  });
  mock.method(storage, "getSetting", async () => undefined);
  mock.method(storage, "getUser", async (id: string) => clone(people.get(id)));
  mock.method(storage, "getUserByEmail", async (email: string) => clone([...people.values()].find(user => user.email === email)));
  mock.method(storage, "getAllUsers", async () => clone([...people.values()]));
  mock.method(storage, "createUser", async (input: any) => {
    const user = { ...input, id: randomUUID(), banned: 0, creditBalanceCents: 0, createdAt: new Date().toISOString() };
    people.set(user.id, user); return clone(user);
  });
  mock.method(storage, "updateUser", async (id: string, updates: any) => {
    const user = people.get(id); if (!user) return undefined;
    Object.assign(user, updates); return clone(user);
  });
  mock.method(storage, "getAllProducts", async () => clone([...inventory.values()]));
  mock.method(storage, "getProduct", async (id: string) => clone(inventory.get(id)));
  mock.method(storage, "updateProduct", async (id: string, updates: any) => {
    const product = inventory.get(id); if (!product) return undefined;
    Object.assign(product, updates); return clone(product);
  });
  mock.method(storage, "getAllOrders", async () => clone([...orderRows.values()]));
  mock.method(storage, "getOrdersByEmail", async (email: string) => clone([...orderRows.values()].filter(order => order.email === email)));
  mock.method(storage, "getOrdersByUserId", async (id: string) => clone([...orderRows.values()].filter(order => order.userId === id)));
  mock.method(storage, "getOrderByOrderId", async (id: string) => clone(orderRows.get(id)));
  mock.method(storage, "getOrderByPaymentId", async (id: string) => clone([...orderRows.values()].find(order => order.paymentId === id)));
  mock.method(storage, "createOrder", async (input: any) => { const order = { ...input, id: randomUUID() }; orderRows.set(order.orderId, order); return clone(order); });
  mock.method(storage, "createOrderWithItems", async (input: any, items: any[]) => {
    const order = { ...input, id: randomUUID(), sentStock: null, deliveryStatus: "pending", deliveryLeaseId: null };
    orderRows.set(order.orderId, order); itemRows.set(order.orderId, items.map(item => ({ ...item, id: randomUUID() })) as OrderItem[]);
    return clone(order);
  });
  mock.method(storage, "getOrderItemsByOrderId", async (id: string) => clone(itemRows.get(id) || []));
  mock.method(storage, "attachPaymentToOrder", async (id: string, updates: any) => {
    const order = orderRows.get(id)!; Object.assign(order, updates, { status: "pending" }); return clone(order);
  });
  mock.method(storage, "updateOrderByOrderId", async (id: string, updates: any) => {
    const order = orderRows.get(id)!; Object.assign(order, updates); return clone(order);
  });
  mock.method(storage, "claimOrderStock", async (id: string) => {
    stockClaims++;
    const order = orderRows.get(id)!;
    Object.assign(order, { status: "fulfilling", sentStock: "delivered-test-credential" });
    return { order: clone(order), productIds: [] };
  });
  mock.method(storage, "claimOrderDelivery", async (id: string) => {
    const order = orderRows.get(id)!; order.deliveryLeaseId = "test-lease"; return clone(order);
  });
  mock.method(storage, "completeOrderDelivery", async (id: string) => {
    const order = orderRows.get(id)!; Object.assign(order, { status: "completed", deliveryStatus: "sent" }); return clone(order);
  });
  mock.method(emailService, "sendOrderEmail", async () => ({ success: true }));
  mock.method(nowPaymentsService, "isConfigured", () => true);
  mock.method(nowPaymentsService, "verifyIpnSignature", (_body: string, signature: string) => signature === "security-test-signature");
  mock.method(nowPaymentsService, "createPayment", async (input: any) => ({ ...input, payment_id: "payment-" + randomUUID(), payment_status: "waiting", pay_address: "test-wallet", pay_amount: 0.001 }));
  mock.method(nowPaymentsService, "getPaymentStatus", async (id: string) => {
    gatewayCalls++;
    const order = [...orderRows.values()].find(order => order.paymentId === id)!;
    return { payment_id: id, order_id: order.orderId, payment_status: "waiting", price_amount: order.totalAmount, price_currency: "usd", pay_currency: "btc", pay_amount: 0.001,
      order: { sentStock: "must-never-leak" }, merchant_secret: "must-never-leak", ...statusOverride } as any;
  });
  app = express(); app.set("trust proxy", isTrustedProxy); app.use(express.json());
  server = createServer(app);
  await registerRoutes(server, app); stopOrderPolling();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  baseUrl = "http://127.0.0.1:" + address.port;
});

beforeEach(() => {
  for (const ws of sockets) ws.terminate(); sockets.clear();
  people.clear(); inventory.clear(); orderRows.clear(); itemRows.clear();
  gatewayCalls = 0; stockClaims = 0; statusOverride = {};
  authLimiter.resetKey("127.0.0.1"); paymentLimiter.resetKey("127.0.0.1");
  apiLimiter.resetKey("127.0.0.1"); globalLimiter.resetKey("127.0.0.1"); imageUploadLimiter.resetKey("admin:admin");
  for (const [id, email, role] of [["customer", "customer@example.test", "user"], ["admin", "admin@example.test", "admin"], ["other", "other@example.test", "user"]]) {
    people.set(id, { id, email, role, password: passwordHash, banned: 0, creditBalanceCents: 0, ipAddress: null, country: null, lastSeenAt: null, createdAt: new Date().toISOString() });
  }
  const product: Product = { id: "parent", name: "Private inventory", description: "Test", price: 1.5, category: "AI", stock: 5, imageUrl: null, countries: [], stockList: "private-stock-secret", enabled: 1, isHot: 0, parentId: null, variantGroupTitle: "Plans", fulfillmentProvider: "mirai", providerPackageCode: "private-package", providerAvailable: 1 };
  // Use local fulfillment at checkout while still proving provider fields are stripped.
  product.fulfillmentProvider = "local";
  inventory.set("parent", product);
  inventory.set("child", { ...product, id: "child", name: "Child", parentId: "parent", stockList: "child-secret" });
  inventory.set("disabled", { ...product, id: "disabled", enabled: 0 });
  inventory.set("unavailable", { ...product, id: "unavailable", fulfillmentProvider: "mirai", providerAvailable: 0 });
  inventory.set("unlimited-unavailable", { ...product, id: "unlimited-unavailable", fulfillmentProvider: "vietcod", providerPackageCode: "private-unlimited-package", providerAvailable: 0 });
});

after(async () => {
  stopOrderPolling();
  for (const ws of sockets) ws.terminate();
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  mock.restoreAll(); await pool.end();
});

describe("public inventory and admin authorization", () => {
  it("keeps image uploads out of shared IP limits and limits them per authenticated admin", async () => {
    const admin = await login("admin@example.test");
    const user = { id: "admin", role: "admin" };
    const uploadRequest = { method: "POST", path: "/api/admin/images/upload", originalUrl: "/api/admin/images/upload?source=product", verifiedUser: user } as any;

    assert.equal(isImageUploadRequest(uploadRequest), true);
    assert.equal(sharedRateLimitSkipsImageUpload(uploadRequest), true);
    assert.equal(imageUploadRateLimitKey(uploadRequest), "admin:admin");
    assert.notEqual(imageUploadRateLimitKey({ ...uploadRequest, verifiedUser: { id: "other-admin", role: "admin" } }), "admin:admin");
    assert.equal(apiRateLimitKey(uploadRequest), "user:admin");
    assert.notEqual(apiRateLimitKey({ ...uploadRequest, verifiedUser: { id: "second-admin", role: "admin" } }), "user:admin");
    assert.equal(isApiRateLimitExempt({ ...uploadRequest, originalUrl: "/api/payments/ipn" } as any), true);
    const gatewayRequest = { path: "/v1/responses", headers: { authorization: "Bearer sk-model-key" }, ip: "203.0.113.4" } as any;
    assert.equal(isAccessGatewayRequest(gatewayRequest), true);
    assert.match(accessGatewayRateLimitKey(gatewayRequest), /^key:[a-f0-9]{64}$/);
    assert.notEqual(accessGatewayRateLimitKey(gatewayRequest), accessGatewayRateLimitKey({ ...gatewayRequest, headers: { authorization: "Bearer sk-other-key" } }));

    const response = await request("/api/admin/images/upload", {
      method: "POST", token: admin, headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("invalid-image"),
    });
    assert.equal(response.response.status, 400);
    assert.notEqual(response.body.error, "Too many requests, please try again later.");
  });

  it("rejects cross-origin login, top-up, and admin mutations in production", async () => {
    const admin = await login("admin@example.test");
    const originalNodeEnv = process.env.NODE_ENV;
    const originalPublicOrigin = process.env.PUBLIC_APP_ORIGIN;
    process.env.NODE_ENV = "production";
    process.env.PUBLIC_APP_ORIGIN = baseUrl;
    try {
      const origin = { Origin: "https://attacker.invalid" };
      assert.equal((await request("/api/auth/login", {
        method: "POST", headers: origin,
        body: { email: "admin@example.test", password },
      })).response.status, 403);
      assert.equal((await request("/api/credit/topups", {
        method: "POST", headers: origin,
        body: { amountCents: 500, payCurrency: "btc" },
      })).response.status, 403);
      assert.equal((await request("/api/products/parent", {
        method: "PATCH", token: admin, headers: origin,
        body: { stockList: "attacker-controlled" },
      })).response.status, 403);
      assert.notEqual(inventory.get("parent")!.stockList, "attacker-controlled");

      const allowed = await request("/api/products/parent", {
        method: "PATCH", token: admin, headers: { Origin: baseUrl },
        body: { description: "Updated by the storefront admin" },
      });
      assert.equal(allowed.response.status, 200, JSON.stringify(allowed.body));
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalPublicOrigin === undefined) delete process.env.PUBLIC_APP_ORIGIN;
      else process.env.PUBLIC_APP_ORIGIN = originalPublicOrigin;
    }
  });

  it("keeps stock secrets private in lists, variants, individual responses, and public broadcasts", async () => {
    const list = await request("/api/products");
    assert.equal(list.response.status, 200); assert.equal(list.body.length, 1);
    for (const product of [list.body[0], list.body[0].variants[0], (await request("/api/products/parent")).body]) {
      for (const field of ["stockList", "fulfillmentProvider", "providerPackageCode", "providerAvailable"]) assert.equal(field in product, false);
    }
    for (const id of ["disabled", "unavailable"]) assert.equal((await request("/api/products/" + id)).response.status, 404);
    const admin = await login("admin@example.test");
    const adminList = await request("/api/products?admin=true", { token: admin });
    assert.equal(adminList.body.find((p: any) => p.id === "parent").stockList, "private-stock-secret");
    assert.equal(adminList.body.find((p: any) => p.id === "unavailable").fulfillmentProvider, "token-access");
    assert.equal(adminList.body.find((p: any) => p.id === "unlimited-unavailable").fulfillmentProvider, "unlimited-access");
    assert.equal(adminList.response.headers.get("cache-control"), "no-store");
    assert.equal((await request("/api/products/unavailable", { method: "PATCH", token: admin, body: { fulfillmentProvider: "token-access", description: "Updated managed access product" } })).response.status, 200);
    assert.equal(inventory.get("unavailable")!.fulfillmentProvider, "mirai");
    const ws = await connect("/ws/products"); const event = socketMessage(ws);
    assert.equal((await request("/api/products/parent", { method: "PATCH", token: admin, body: { stockList: "new-private-secret" } })).response.status, 200);
    assert.deepEqual(await event, { type: "product_updated", product: { id: "parent" } });
  });

  it("rejects every protected admin API without an admin session", async () => {
    const customer = await login();
    const routes = (app as any)._router.stack.filter((layer: any) => layer.route && (
      String(layer.route.path).startsWith("/api/admin/") || layer.route.stack.some((entry: any) => entry.handle.name === "requireAdmin")
    )).map((layer: any) => ({ path: String(layer.route.path).replace(/:[A-Za-z]+/g, "test"), method: Object.keys(layer.route.methods)[0].toUpperCase() }));
    assert.ok(routes.length >= 60);
    for (const route of routes) {
      for (const token of [undefined, customer]) {
        const result = await request(route.path, { method: route.method, token, ...(route.method === "GET" ? {} : { body: {} }) });
        assert.ok([401, 403].includes(result.response.status), route.method + " " + route.path + " returned " + result.response.status);
      }
    }
    assert.equal((await request("/api/products?admin=true")).response.status, 401);
    assert.equal((await request("/api/products?admin=true", { token: customer })).response.status, 403);
  });

  it("cannot manufacture orders or reduce inventory through the retired legacy endpoint", async () => {
    const forged = { orderId: "forged", productId: "parent", quantity: -100, totalAmount: 0, status: "completed", sentStock: "forged" };
    assert.equal((await request("/api/orders", { method: "POST", body: forged })).response.status, 401);
    assert.equal((await request("/api/orders", { method: "POST", token: await login(), body: forged })).response.status, 403);
    assert.equal((await request("/api/orders", { method: "POST", token: await login("admin@example.test"), body: forged })).response.status, 410);
    assert.equal(orderRows.size, 0); assert.equal(inventory.get("parent")!.stock, 5);
  });

  it("ignores an attempted admin role and credit balance during public registration", async () => {
    const result = await request("/api/auth/register", { method: "POST", body: { email: "new@example.test", password, role: "admin", creditBalanceCents: 999999 } });
    assert.equal(result.response.status, 201); assert.equal(result.body.user.role, "user"); assert.equal(result.body.user.creditBalanceCents, 0);
    assert.equal((await request("/api/admin/registered-users", { token: result.body.token })).response.status, 403);
  });
});

describe("payment and order ownership", () => {
  it("protects guest receipts while preserving a complete guest payment and delivery flow", async () => {
    const payment = await checkout(); assert.ok(payment.receipt);
    const order = orderRows.get(payment.orderId)!;
    assert.equal(order.totalAmount, 1.5); assert.equal(order.status, "pending"); assert.equal(order.userId, undefined); assert.equal(order.sentStock, null);
    assert.equal(inventory.get("parent")!.stock, 5);
    for (const suffix of ["status", "poll"]) assert.equal((await request("/api/payments/" + payment.paymentId + "/" + suffix)).response.status, 404);
    assert.equal(gatewayCalls, 0);
    const status = await request("/api/payments/" + payment.paymentId + "/poll", { receipt: payment.receipt });
    assert.equal(status.response.status, 200); assert.equal("order" in status.body, false); assert.equal("merchant_secret" in status.body, false);
    assert.equal((await request("/api/orders/" + payment.orderId)).response.status, 404);
    statusOverride = { payment_status: "finished" };
    assert.equal((await request("/api/payments/" + payment.paymentId + "/poll", { receipt: payment.receipt })).response.status, 200);
    assert.equal(stockClaims, 1);
    const delivery = await request("/api/orders/" + payment.orderId, { receipt: payment.receipt });
    assert.equal(delivery.body.status, "completed"); assert.equal(delivery.body.sentStock, "delivered-test-credential");
    assert.equal("deliveryLeaseId" in delivery.body, false);
    assert.equal((await request("/api/payments/" + payment.paymentId + "/poll", { receipt: payment.receipt })).response.status, 200);
    assert.equal(stockClaims, 1);
  });

  it("does not grant guest orders to someone who registers or logs in with the checkout email", async () => {
    const guest = await checkout(undefined, "customer@example.test");
    const customer = await login();
    assert.deepEqual((await request("/api/auth/orders", { token: customer })).body, []);
    assert.equal((await request("/api/orders/" + guest.orderId, { token: customer })).response.status, 404);
    assert.equal((await request("/api/payments/" + guest.paymentId + "/poll", { token: customer })).response.status, 404);
    const owned = await checkout(customer, "other@example.test");
    assert.equal(owned.receipt, undefined);
    assert.equal(orderRows.get(owned.orderId)!.userId, "customer");
    const history = await request("/api/auth/orders", { token: customer });
    assert.deepEqual(history.body.map((order: any) => order.orderId), [owned.orderId]);
    assert.equal((await request("/api/payments/" + owned.paymentId + "/poll", { token: customer })).response.status, 200);
    assert.equal((await request("/api/payments/" + owned.paymentId + "/poll", { token: await login("other@example.test") })).response.status, 404);
  });

  it("binds guest access tokens to one payment and rejects tampering or expiry", async () => {
    const first = await checkout(); const second = await checkout();
    assert.equal((await request("/api/payments/" + second.paymentId + "/poll", { receipt: first.receipt })).response.status, 404);
    const key = randomBytes(32), now = Date.now(); const receipt = createPaymentAccessToken("one", key, now);
    assert.equal(verifyPaymentAccessToken(receipt, "one", key, now + 1), true);
    assert.equal(verifyPaymentAccessToken(receipt, "two", key, now), false);
    assert.equal(verifyPaymentAccessToken(receipt, "one", randomBytes(32), now), false);
    assert.equal(verifyPaymentAccessToken(receipt, "one", key, now + 31 * 86400000), false);
    assert.equal(verifyPaymentAccessToken("x" + receipt, "one", key, now), false);
    assert.equal(verifyPaymentAccessToken(undefined, "one", key, now), false);
  });

  it("rejects signed callbacks for a different payment or the wrong paid amount", async () => {
    const payment = await checkout();
    const callback = { payment_id: payment.paymentId, order_id: payment.orderId, payment_status: "finished", price_amount: 1.5, price_currency: "usd" };
    for (const updates of [{ payment_id: "wrong-payment" }, { price_amount: 0.01 }, { price_currency: "eur" }]) {
      const response = await fetch(baseUrl + "/api/payments/ipn", { method: "POST", headers: { "Content-Type": "application/json", "x-nowpayments-sig": "security-test-signature" }, body: JSON.stringify({ ...callback, ...updates }) });
      assert.equal(response.status, 500); await response.json();
      assert.equal(orderRows.get(payment.orderId)!.status, "pending"); assert.equal(stockClaims, 0);
    }
    const valid = await fetch(baseUrl + "/api/payments/ipn", { method: "POST", headers: { "Content-Type": "application/json", "x-nowpayments-sig": "security-test-signature" }, body: JSON.stringify(callback) });
    assert.equal(valid.status, 200); await valid.json(); assert.equal(stockClaims, 1);
  });

  it("requires payment ownership for WebSocket subscriptions and strips internal status fields", async () => {
    const payment = await checkout(); const ws = await connect("/ws/payments");
    let event = socketMessage(ws); ws.send(JSON.stringify({ type: "subscribe", paymentId: payment.paymentId }));
    assert.equal((await event).type, "error"); assert.equal(gatewayCalls, 0);
    event = socketMessage(ws); ws.send(JSON.stringify({ type: "subscribe", paymentId: payment.paymentId, paymentAccessToken: payment.receipt }));
    const status = await event; assert.equal(status.type, "payment_status"); assert.equal("order" in status.status, false); assert.equal("merchant_secret" in status.status, false);
    const customer = await login(); const owned = await checkout(customer);
    const privateWs = await connect("/ws/payments", customer);
    event = socketMessage(privateWs); privateWs.send(JSON.stringify({ type: "subscribe", paymentId: owned.paymentId }));
    assert.equal((await event).type, "payment_status");
  });
});

describe("sessions and private WebSockets", () => {
  it("rejects anonymous and non-admin access to every admin stream", async () => {
    const customer = await login();
    for (const path of ["/ws/orders", "/ws/database", "/ws/updates", "/ws/referrals"]) {
      await rejectsSocket(path); await rejectsSocket(path, customer);
    }
    await rejectsSocket("/ws/credits");
    const ws = await connect("/ws/session"); const closed = socketClosed(ws); ws.send(JSON.stringify({ type: "auth", token: "invented-token" }));
    assert.equal(await closed, 4401);
  });

  it("revokes admin access after a role change even when an old token still exists", async () => {
    const admin = await login("admin@example.test"); const ws = await connect("/ws/orders", admin); const closed = socketClosed(ws);
    people.get("admin")!.role = "user";
    assert.equal((await request("/api/admin/registered-users", { token: admin })).response.status, 401);
    assert.equal(await closed, 4401);
  });

  it("closes credit and session streams when an admin resets a user's password", async () => {
    const customer = await login(); const admin = await login("admin@example.test");
    const credits = await connect("/ws/credits", customer); const creditClosed = socketClosed(credits);
    const session = await connect("/ws/session"); session.send(JSON.stringify({ type: "auth", token: customer }));
    // Confirm the account still resolves before revocation; session and credit sockets share the same token.
    const account = await request("/api/auth/session", { token: customer }); assert.equal(account.response.status, 200);
    const result = await request("/api/admin/users/customer", { method: "PATCH", token: admin, body: { newPassword: "a-new-secure-password" } });
    assert.equal(result.response.status, 200); assert.equal(await creditClosed, 4401);
    assert.equal((await request("/api/auth/session", { token: customer })).response.status, 401);
  });

  it("keeps the verified current session usable after changing its own password", async () => {
    const customer = await login();
    const change = await request("/api/auth/change-password", { method: "POST", token: customer, body: { currentPassword: password, newPassword: "changed-secure-password" } });
    assert.equal(change.response.status, 200);
    assert.equal((await request("/api/auth/session", { token: customer })).response.status, 200);
  });

  it("rejects previously issued sessions after a ban or email change", async () => {
    const customer = await login(); const ws = await connect("/ws/credits", customer); const closed = socketClosed(ws);
    people.get("customer")!.email = "changed@example.test";
    assert.equal((await request("/api/credit/activity", { token: customer })).response.status, 401); assert.equal(await closed, 4401);
    people.get("customer")!.email = "customer@example.test";
    const another = await login(); people.get("customer")!.banned = 1;
    assert.equal((await request("/api/auth/orders", { token: another })).response.status, 401);
  });
});

describe("notification content safety", () => {
  it("includes delivered credentials in completed order notifications sent to the admin channel", async t => {
    let sent: any;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => { sent = JSON.parse(String(init.body)); return Response.json({ ok: true }); });
    const result = await sendOrderNotification("test-token", "test-channel", { orderId: "<b>untrusted</b>", productName: "Product & credits", quantity: 1, totalAmount: 1.5, status: "completed", email: "customer@example.test", sentStock: "<secret>&credential", payCurrency: "xrp", ipAddress: "203.0.113.9", country: "PH" } as Order, true);
    assert.equal(result.success, true); assert.equal(sent.parse_mode, undefined);
    assert.match(sent.text, /ORDER STATUS UPDATE/); assert.match(sent.text, /COMPLETED/); assert.match(sent.text, /DELIVERED ITEMS/); assert.ok(sent.text.includes("<secret>&credential"));
    assert.match(sent.text, /IP: 203\.0\.113\.9/); assert.match(sent.text, /Country: PH/);
    await sendOrderNotification("test-token", "test-channel", { orderId: "admin", quantity: 1, totalAmount: 1, status: "pending", ipAddress: null, country: null } as Order);
    assert.ok(!sent.text.includes("IP:")); assert.ok(!sent.text.includes("Country:"));
  });

  it("escapes customer-controlled order fields in transactional email HTML", () => {
    const result = (emailService as any).getEmailTemplate({ orderId: '<a href="https://evil.example">pay here</a>', productName: "<script>alert(1)</script>", totalAmount: "1.50", stockItem: "<img src=x onerror=alert(1)>&credential", themeColor: "#ffffff", themeRgba02: "rgba(0,0,0,0.2)" });
    assert.ok(!result.htmlContent.includes("<script>")); assert.ok(!result.htmlContent.includes("<img src=x")); assert.ok(!result.htmlContent.includes('<a href="https://evil.example">'));
    assert.ok(result.htmlContent.includes("&lt;img")); assert.ok(result.htmlContent.includes("&amp;credential"));
  });
});


describe("customer visitor tracking and administrator privacy", () => {
  const trustedHeaders = { "X-Forwarded-For": "203.0.113.9, 173.245.48.10", "CF-Connecting-IP": "203.0.113.9", "CF-IPCountry": "PH" };
  it("stores registration and login context but never exposes it in customer sessions", async () => {
    const registration = await request("/api/auth/register", { method: "POST", headers: trustedHeaders, body: { email: "tracking@example.test", password } });
    assert.equal(registration.response.status, 201);
    const created = [...people.values()].find(user => user.email === "tracking@example.test")!;
    assert.equal(created.ipAddress, "203.0.113.9"); assert.equal(created.country, "PH"); assert.ok(created.lastSeenAt);
    assert.equal("ipAddress" in registration.body.user, false);
    const result = await request("/api/auth/login", { method: "POST", headers: { ...trustedHeaders, "CF-Connecting-IP": "203.0.113.10", "CF-IPCountry": "US" }, body: { email: created.email, password } });
    assert.equal(result.response.status, 200);
    assert.equal(people.get(created.id)!.ipAddress, "203.0.113.10"); assert.equal(people.get(created.id)!.country, "US");
    assert.equal("country" in result.body.user, false);
    const session = await request("/api/auth/session", { token: result.body.token });
    assert.equal("ipAddress" in session.body.user, false);
  });

  it("stores checkout context for guests and members but not administrator purchases", async () => {
    for (const email of [undefined, "customer@example.test", "admin@example.test"]) {
      const token = email ? await login(email) : undefined;
      const orderId = "ORDER-tracking-" + randomUUID();
      const result = await request("/api/payments/create", { method: "POST", token, headers: trustedHeaders, body: { currency: "btc", orderId, email: email || "guest@example.test", productId: "parent", quantity: 1 } });
      assert.equal(result.response.status, 200, JSON.stringify(result.body));
      const order = orderRows.get(orderId)!;
      assert.equal(order.ipAddress, email === "admin@example.test" ? null : "203.0.113.9");
      assert.equal(order.country, email === "admin@example.test" ? null : "PH");
    }
    const administrator = people.get("admin")!;
    assert.equal(administrator.ipAddress, null); assert.equal(administrator.country, null); assert.equal(administrator.lastSeenAt, null);
    const admin = await login("admin@example.test");
    const list = await request("/api/admin/registered-users", { token: admin });
    assert.equal(list.body.find((u: any) => u.role === "admin").ipAddress, null);
  });

  it("does not accept forged Cloudflare country/IP headers through a non-Cloudflare client", async () => {
    const result = await request("/api/auth/login", { method: "POST", headers: { "X-Forwarded-For": "203.0.113.12", "CF-Connecting-IP": "198.51.100.8", "CF-IPCountry": "US" }, body: { email: "customer@example.test", password } });
    assert.equal(result.response.status, 200);
    assert.equal(people.get("customer")!.ipAddress, "203.0.113.12"); assert.equal(people.get("customer")!.country, null);
    // A connection to Node from an untrusted peer ignores every forwarded header.
    const req = { socket: { remoteAddress: "198.51.100.7" }, ips: [], ip: "198.51.100.7", get: (name: string) => ({ "cf-connecting-ip": "203.0.113.9", "cf-ipcountry": "PH", "x-forwarded-for": "203.0.113.9" }[name]) };
    assert.deepEqual(visitorTracking(req as any), { ipAddress: "198.51.100.7", country: null });
    assert.equal(isTrustedProxy("198.51.100.7"), false);
    assert.deepEqual(visitorTracking(req as any, "admin"), { ipAddress: null, country: null });
  });

  it("preserves normalized customer backup tracking while clearing all administrator tracking", () => {
    const isAdmin = adminTrackingPredicate([{ id: "admin-id", email: "ADMIN@example.test", role: "admin" }]);
    const customer = { userId: "customer", ip_address: "::ffff:203.0.113.8", country: "ph", lastSeenAt: "2026-12-03T00:00:00Z" };
    const safe = sanitizeTracking(customer, isAdmin(customer));
    assert.equal(safe.ipAddress, "203.0.113.8"); assert.equal(safe.country, "PH"); assert.equal("ip_address" in safe, false);
    const admin = { userId: "admin-id", ipAddress: "203.0.113.8", country: "PH", lastSeenAt: "yesterday" };
    assert.deepEqual(sanitizeTracking(admin, isAdmin(admin)), { ...admin, ipAddress: null, country: null, lastSeenAt: null });
    assert.equal(isAdmin({ email: "admin@example.test" }), true);
    assert.deepEqual(sanitizeTracking({}, false), { ipAddress: null, country: null });
    assert.deepEqual(sanitizeTracking({ ip: "invalid", country: "Unknown" }, false), { ipAddress: null, country: null });
  });
});

describe("validated gateway status publication", () => {
  it("rejects mismatched polling and socket status before publishing them", async () => {
    const payment = await checkout();
    const ws = await connect("/ws/payments");
    let event = socketMessage(ws); ws.send(JSON.stringify({ type: "subscribe", paymentId: payment.paymentId, paymentAccessToken: payment.receipt }));
    assert.equal((await event).type, "payment_status");
    const messages: any[] = []; ws.on("message", data => messages.push(JSON.parse(String(data))));
    statusOverride = { payment_id: "wrong-payment", payment_status: "finished" };
    const poll = await request("/api/payments/" + payment.paymentId + "/poll", { receipt: payment.receipt });
    assert.equal(poll.response.status, 500);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(messages.length, 0); assert.equal(stockClaims, 0);
    const another = await connect("/ws/payments"); event = socketMessage(another);
    another.send(JSON.stringify({ type: "subscribe", paymentId: payment.paymentId, paymentAccessToken: payment.receipt }));
    assert.equal((await event).type, "error");
  });
});


describe("JSON visitor tracking backup compatibility", () => {
  it("round-trips customer tracking, removes admin tracking, and accepts older backups", async t => {
    const tables = new Map<string, any[]>([
      ["users", [
        { ...people.get("customer"), ipAddress: "203.0.113.9", country: "PH", lastSeenAt: "2026-12-03T00:00:00Z" },
        { ...people.get("admin"), ipAddress: "203.0.113.10", country: "US", lastSeenAt: "2026-12-03T00:00:00Z" },
      ]],
      ["orders", [
        { id: "order-customer", orderId: "customer-order", userId: "customer", email: "customer@example.test", ipAddress: "203.0.113.9", country: "PH" },
        { id: "order-admin", orderId: "admin-order", userId: "admin", email: "admin@example.test", ipAddress: "203.0.113.10", country: "US" },
      ]],
    ]);
    let importing = false;
    t.mock.method(db, "select", () => ({ from: (table: any) => ({
      then: (resolve: (value: any) => any) => Promise.resolve(clone(tables.get(getTableName(table)) || [])).then(resolve),
      where: async () => { assert.equal(importing, true); return []; },
    }) }));
    t.mock.method(db, "insert", (table: any) => ({ values: async (value: any) => {
      const key = getTableName(table), rows = tables.get(key) || [];
      rows.push(clone(value)); tables.set(key, rows);
    } }));
    const backup = await exportDatabase("test-export", () => {});
    assert.equal(backup.tables.users.data[0].ipAddress, "203.0.113.9");
    assert.equal(backup.tables.orders.data[0].country, "PH");
    assert.equal(backup.tables.users.data[1].ipAddress, null); assert.equal(backup.tables.users.data[1].lastSeenAt, null);
    assert.equal(backup.tables.orders.data[1].ipAddress, null);
    // Include an old-format order without any tracking fields.
    backup.tables.orders.data.push({ id: "legacy", orderId: "legacy", email: "legacy@example.test" });
    tables.clear(); importing = true;
    const restored = await importDatabase("test-import", backup, () => {});
    assert.equal(restored.success, true, restored.message);
    assert.equal(tables.get("users")![0].ipAddress, "203.0.113.9");
    assert.equal(tables.get("users")![1].ipAddress, null);
    assert.equal(tables.get("users")![1].lastSeenAt, null);
    assert.equal(tables.get("orders")![0].country, "PH");
    assert.equal(tables.get("orders")![1].ipAddress, null);
    assert.equal(tables.get("orders")![2].ipAddress, null);
  });
});
