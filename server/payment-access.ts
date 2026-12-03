import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PURPOSE = "buybit-payment-access-v1:";

export function createPaymentAccessToken(paymentId: string, key: Buffer, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ paymentId, expiresAt: now + MAX_AGE_MS })).toString("base64url");
  const signature = createHmac("sha256", key).update(PURPOSE + payload).digest("base64url");
  return payload + "." + signature;
}

export function verifyPaymentAccessToken(token: unknown, paymentId: string, key: Buffer, now = Date.now()): boolean {
  if (typeof token !== "string" || token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) return false;
  try {
    const [payload, signature] = token.split(".");
    const expected = createHmac("sha256", key).update(PURPOSE + payload).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return data.paymentId === paymentId && Number.isSafeInteger(data.expiresAt) && data.expiresAt > now && data.expiresAt <= now + MAX_AGE_MS;
  } catch { return false; }
}
