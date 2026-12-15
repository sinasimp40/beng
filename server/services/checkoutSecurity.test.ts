import assert from "node:assert/strict";
import test from "node:test";
import { validBlockIdentity } from "./checkoutSecurity";

test("manual blocks require valid IP addresses or account identifiers", () => {
  assert.equal(validBlockIdentity("ip", "203.0.113.5"), "203.0.113.5");
  assert.equal(validBlockIdentity("ip", "203.0.113.999"), null);
  assert.equal(validBlockIdentity("user", "CUSTOMER@example.test"), "customer@example.test");
  assert.equal(validBlockIdentity("user", "malformed address"), null);
});
