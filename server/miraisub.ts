import { z } from "zod";
import { creditCatalogSchema, creditFamilySchema, type CreditCatalog } from "@shared/credit-access";

export { buildCreditSetup } from "@shared/credit-access";

const PORTAL_ORIGIN = "https://miraisub.tech";
const GATEWAY_ORIGIN = "https://api.miraisub.tech";
export const MIRAI_SUB_CODE_PATTERN = /^MS-(?:[A-Z0-9]{4}-){2}[A-Z0-9]{4}$/i;
export const isMiraiSubCode = (value: string) => MIRAI_SUB_CODE_PATTERN.test(value.trim());

export class CreditAccessError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}
const errorMessages: Record<string, string> = {
  invalid_code: "Enter a code in the MS-XXXX-XXXX-XXXX format.", code_not_found: "This access code was not found.",
  code_busy: "This code is being activated. Wait a few seconds, then check it again.",
  key_removed: "The key for this code is no longer available. Contact support.",
  rate_limited: "Too many requests. Please wait a minute and try again.",
  invalid_key: "This API key could not be verified.", key_not_found: "This API key could not be verified.",
  plan_mismatch: "The code and existing key must use the same credit plan.", family_mismatch: "The code and key must use the same model family.",
};
async function jsonResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const raw: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = z.object({ error: z.string().optional() }).safeParse(raw);
    throw new CreditAccessError(errorMessages[error.success ? error.data.error || "" : ""] || "The credit access service could not complete this request. Please try again shortly.", response.status === 429 ? 429 : response.status >= 500 ? 502 : 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new CreditAccessError("The credit access service returned an unexpected response. Please try again shortly.");
  return parsed.data;
}
async function portalRequest<T>(path: string, body: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
  const response = await fetch(`${PORTAL_ORIGIN}${path}`, {
    method: "POST", redirect: "error",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "BuyBit-Access/1.0" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  return jsonResponse(response, schema);
}
const previewSchema = z.object({ status: z.enum(["unused", "redeemed", "processing"]), family: creditFamilySchema, usd: z.number().nonnegative(), days: z.number().positive(), source: z.string().optional(), redeemed_at: z.union([z.string(), z.number()]).nullable().optional() });
const usageSchema = z.object({ key: z.string().optional(), family: creditFamilySchema, plan: z.string().optional(), source: z.string().optional(), state: z.string(), limit_usd: z.number().nonnegative(), used_usd: z.number().nonnegative(), expires_at: z.union([z.string(), z.number()]).nullable().optional(), stats24h: z.object({ ok: z.number().nonnegative().optional(), err: z.number().nonnegative().optional(), tokens: z.number().nonnegative().optional(), usd: z.number().nonnegative().optional() }).optional() });
// The credit service emits null for timing and token fields when a request
// fails before that measurement exists. Keep those records instead of
// rejecting the complete history response because one field is null.
const nullableNumber = z.number().finite().nullable().optional();
const nullableText = z.string().nullable().optional();
const historyItemSchema = z.object({
  created_at: z.union([z.string(), z.number()]).nullable().optional(),
  model: nullableText,
  kind: nullableText,
  status: nullableText,
  ok: z.boolean().nullable().optional(),
  status_code: z.union([z.string(), z.number()]).nullable().optional(),
  input_tokens: nullableNumber,
  output_tokens: nullableNumber,
  cache_creation_tokens: nullableNumber,
  cache_read_tokens: nullableNumber,
  cost: nullableNumber,
  duration_ms: nullableNumber,
  endpoint: nullableText,
}).passthrough();
const historyObjectSchema = z.object({ items: z.array(historyItemSchema).default([]) }).passthrough();
// Accept the documented envelope as well as a bare item list or a `data`
// envelope. Different upstream deployments have returned all three shapes.
const historyResponseSchema = z.preprocess((value) => {
  if (Array.isArray(value)) return { items: value };
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.items)) return record;
  const data = record.data;
  if (Array.isArray(data)) return { items: data };
  if (data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).items)) return data;
  return record;
}, historyObjectSchema);
const redeemSchema = z.object({ key: z.string().regex(/^sk-[A-Za-z0-9_-]+$/), family: creditFamilySchema.optional(), topped_up: z.boolean().optional(), already: z.boolean().optional() });
export type MiraiSubUsage = z.infer<typeof usageSchema>;
export type MiraiSubHistoryItem = z.infer<typeof historyItemSchema>;
export const parseMiraiSubHistory = (value: unknown) => historyResponseSchema.parse(value);
function normalizeMiraiSubKey(key: string) {
  const value = key.trim();
  if (!/^sk-[A-Za-z0-9_-]{6,300}$/.test(value)) throw new CreditAccessError(errorMessages.invalid_key, 400);
  return value;
}
export const previewMiraiSubCode = (code: string) => {
  if (!isMiraiSubCode(code)) throw new CreditAccessError(errorMessages.invalid_code, 400);
  return portalRequest("/api/redeem/preview", { code: code.trim().toUpperCase() }, previewSchema);
};
export const checkMiraiSubKey = (key: string) => portalRequest("/api/check", { key: normalizeMiraiSubKey(key) }, usageSchema);
export const getMiraiSubHistory = (key: string): Promise<{ items: MiraiSubHistoryItem[] }> => portalRequest<{ items: MiraiSubHistoryItem[] }>("/api/history", { key: normalizeMiraiSubKey(key) }, historyResponseSchema as z.ZodType<{ items: MiraiSubHistoryItem[] }>);

export async function redeemMiraiSubCode(code: string, existingKey?: string) {
  const preview = await previewMiraiSubCode(code);
  if (preview.status === "processing") throw new CreditAccessError(errorMessages.code_busy, 409);
  if (existingKey) {
    if (preview.status !== "unused") throw new CreditAccessError("This code has already been redeemed. Use Show API key to recover its key.", 409);
    const existing = await checkMiraiSubKey(existingKey);
    if (existing.family !== preview.family || existing.limit_usd !== preview.usd) throw new CreditAccessError(errorMessages.plan_mismatch, 400);
  }
  // Never retry this mutation, never fall back to creating a new key when
  // renewing, and leave upstream to atomically enforce code consumption.
  const redeemed = await portalRequest("/api/redeem", { code: code.trim().toUpperCase(), ...(existingKey ? { existing_key: existingKey.trim() } : {}) }, redeemSchema);
  let usage: MiraiSubUsage | undefined;
  try { usage = await checkMiraiSubKey(redeemed.key); } catch { /* Redemption already succeeded: do not turn a failed usage refresh into a failed activation. */ }
  return { api_key: redeemed.key, provider: "sub" as const, family: usage?.family || redeemed.family || preview.family, already: redeemed.already, topped_up: redeemed.topped_up, usd: preview.usd, days: preview.days, limit_usd: usage?.limit_usd ?? preview.usd, used_usd: usage?.used_usd, expires_at: usage?.expires_at };
}

export function normalizeCreditHistory(item: MiraiSubHistoryItem) {
  const kind = String(item.kind || "").toLowerCase();
  const httpStatus = Number(item.status_code);
  const succeeded = item.ok === true || ["ok", "success", "succeeded"].includes(kind) || (!kind && Number.isFinite(httpStatus) && httpStatus >= 200 && httpStatus < 400);
  return {
    created_at: item.created_at ?? undefined,
    model: item.model ?? undefined,
    status: succeeded ? "success" : "error",
    error_code: !succeeded && item.status_code != null ? String(item.status_code) : undefined,
    prompt_tokens: item.input_tokens ?? undefined,
    completion_tokens: item.output_tokens ?? undefined,
    cache_write_tokens: item.cache_creation_tokens ?? undefined,
    cache_read_tokens: item.cache_read_tokens ?? undefined,
    total_tokens: (item.input_tokens ?? 0) + (item.output_tokens ?? 0) + (item.cache_creation_tokens ?? 0) + (item.cache_read_tokens ?? 0),
    cost_usd: item.cost ?? undefined,
    endpoint: item.endpoint ?? undefined,
    duration_ms: item.duration_ms ?? undefined,
  };
}
function sanitizeMiraiSubCatalog(value: CreditCatalog): CreditCatalog {
  return { ...value, plans: value.plans.map(({ source: _source, ...plan }) => plan) };
}
let catalogCache: { value: CreditCatalog; at: number; fetchedAt: string } | undefined;
let catalogRequest: Promise<CreditCatalog> | undefined;
export async function getMiraiSubCatalog(): Promise<CreditCatalog> {
  if (catalogCache && Date.now() - catalogCache.at < 15000) return { ...catalogCache.value, stale: false, fetched_at: catalogCache.fetchedAt };
  if (!catalogRequest) catalogRequest = (async () => {
    try {
      const response = await fetch(`${PORTAL_ORIGIN}/api/catalog`, { headers: { Accept: "application/json", "User-Agent": "BuyBit-Access-Catalog/1.0" }, redirect: "error", signal: AbortSignal.timeout(15000) });
      const value = sanitizeMiraiSubCatalog(await jsonResponse(response, creditCatalogSchema));
      const fetchedAt = new Date().toISOString();
      catalogCache = { value, at: Date.now(), fetchedAt };
      return { ...value, stale: false, fetched_at: fetchedAt };
    } catch (error) {
      // Serve the last valid table during a transient portal outage.
      if (catalogCache) return { ...catalogCache.value, stale: true, fetched_at: catalogCache.fetchedAt };
      throw error;
    }
  })().finally(() => { catalogRequest = undefined; });
  return catalogRequest;
}
function creditGatewayPath(path: string, anthropic = false) {
  const pathname = path.split("?")[0];
  if (!pathname.startsWith("/") || pathname.startsWith("//") || /\\|\.\.|%2e|%2f|%5c|[\u0000-\u001f]/i.test(pathname)) throw new CreditAccessError("Invalid API path", 400);
  return `${GATEWAY_ORIGIN}${anthropic ? "" : "/v1"}${path}`;
}
export { creditGatewayPath };

export async function forwardMiraiSubApi(path: string, init: RequestInit = {}) {
  return fetch(creditGatewayPath(path), { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000) });
}
export async function forwardMiraiSubAnthropicApi(path: string, init: RequestInit = {}) {
  return fetch(creditGatewayPath(path, true), { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000) });
}
export async function getMiraiSubGatewayStatus(): Promise<{ status: "operational" | "degraded" | "down"; message: string; configured: true }> {
  try {
    const response = await fetch(`${GATEWAY_ORIGIN}/v1/models`, { headers: { Accept: "application/json", "User-Agent": "BuyBit-Status-Check/1.0" }, redirect: "error", signal: AbortSignal.timeout(5000) });
    const json: unknown = await response.json().catch(() => null);
    if (response.status === 429) return { status: "degraded", message: "Credit API gateway is rate-limited", configured: true };
    if ((response.status === 401 && z.object({ code: z.literal("API_KEY_REQUIRED") }).safeParse(json).success) || response.ok && json !== null) return { status: "operational", message: "Credit API gateway is reachable; model availability may vary", configured: true };
    return { status: response.status === 403 ? "degraded" : "down", message: "Credit API gateway is unavailable", configured: true };
  } catch { return { status: "down", message: "Credit API gateway is unreachable or timed out", configured: true }; }
}
