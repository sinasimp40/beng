import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSupportTelegram, validBlockIdentity } from "./checkoutSecurity";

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
