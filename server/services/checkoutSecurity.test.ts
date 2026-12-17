import assert from "node:assert/strict";
import test from "node:test";
import { isTopupConfirming, matchingAttempts, normalizeSupportTelegram, validBlockIdentity, type SecurityConfig } from "./checkoutSecurity";

const config: SecurityConfig = {
  enabled: true, attemptLimit: 5, windowMinutes: 5, blockDurationMinutes: 60,
  supportTelegram: "", manualBlocks: [], autoBlocks: [], updatedAt: "",
};
const customer = { userId: "customer", ip: "203.0.113.10", role: "user" };
const now = Date.now();
const mixed = ["ORDER-1", "CREDIT-2", "ORDER-3", "ORDER-4", "CREDIT-5"].map((reference, index) => ({
  reference, ipAddress: customer.ip, userId: customer.userId, country: "PH",
  createdAt: new Date(now - (4 - index) * 60_000).toISOString(),
}));

test("orders and top-ups reach the configured threshold together on the fifth attempt", () => {
  assert.deepEqual(matchingAttempts(customer, mixed.slice(0, 4), config, now), []);
  const matches = matchingAttempts(customer, mixed, config, now);
  assert.deepEqual(matches.map(row => row.target), ["user", "ip"]);
  assert.equal(matches[0].attempts.length, 5);
  assert.deepEqual(matchingAttempts(customer, mixed, { ...config, attemptLimit: 6 }, now), []);
  assert.deepEqual(matchingAttempts(customer, mixed, config, now + 60_001), []);
});

test("account and IP are independent, with admin and disabled protection exemptions", () => {
  const topups = mixed.map((row, index) => ({ ...row, reference: "CREDIT-" + index }));
  const rotating = topups.map((row, index) => ({ ...row, ipAddress: "203.0.113." + index }));
  const shared = topups.map((row, index) => ({ ...row, userId: "customer-" + index }));
  assert.deepEqual(matchingAttempts(customer, rotating, config, now).map(row => row.target), ["user"]);
  assert.deepEqual(matchingAttempts(customer, shared, config, now).map(row => row.target), ["ip"]);
  assert.deepEqual(matchingAttempts(customer, [...rotating.slice(0, 3), ...shared.slice(3)], config, now), []);
  assert.deepEqual(matchingAttempts({ ...customer, role: "admin" }, topups, config, now), []);
  assert.deepEqual(matchingAttempts(customer, topups, { ...config, enabled: false }, now), []);
});

test("gateway confirmation releases a top-up even while its local status is pending", () => {
  for (const gatewayStatus of ["confirming", "confirmed", "sending", "finished"]) {
    assert.equal(isTopupConfirming({ status: "pending", gatewayStatus }), true);
  }
  for (const gatewayStatus of ["waiting", "partially_paid", "expired", "failed", null]) {
    assert.equal(isTopupConfirming({ status: "pending", gatewayStatus }), false);
  }
  assert.equal(isTopupConfirming({ status: "completed", gatewayStatus: "waiting" }), true);
});

test("manual blocks require valid IP addresses or account identifiers", () => {
  assert.equal(validBlockIdentity("ip", "203.0.113.5"), "203.0.113.5");
  assert.equal(validBlockIdentity("ip", "203.0.113.999"), null);
  assert.equal(validBlockIdentity("user", "CUSTOMER@example.test"), "customer@example.test");
  assert.equal(validBlockIdentity("user", "malformed address"), null);
});

test("Telegram support contact accepts usernames and safe t.me links", () => {
  assert.equal(normalizeSupportTelegram("@buybit_support"), "https://t.me/buybit_support");
  assert.equal(normalizeSupportTelegram("https://t.me/buybit_support"), "https://t.me/buybit_support");
  assert.equal(normalizeSupportTelegram(""), "");
  assert.equal(normalizeSupportTelegram("https://evil.example/buybit_support"), null);
  assert.equal(normalizeSupportTelegram("bad username"), null);
});
