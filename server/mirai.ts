import { randomUUID } from "node:crypto";
import { decryptToken, encryptToken } from "./services/databaseBackupService";
import { storage } from "./storage";
import type { Product } from "@shared/schema";

const MIRAI_BASE_URL = "https://api.miraiapi.com/api/reseller/v1";
const MIRAI_PUBLIC_API_URL = "https://api.miraiapi.com/api";
const MIRAI_OPENAI_URL = "https://api.miraiapi.com/v1";
const KEY_SETTING = "mirai_reseller_api_key";

export interface MiraiPackage {
  code: string;
  group?: string;
  name: string;
  quota_tokens?: number;
  duration_seconds?: number;
  retail_price_vnd?: number;
  reseller_price_vnd: number;
  models?: string[];
  remaining_today?: number;
  unlimited?: boolean;
  // These optional flags are respected if Mirai returns them in a future live catalog.
  enabled?: boolean;
  active?: boolean;
  available?: boolean;
}

interface MiraiResponse<T> { success: boolean; data?: T; message?: string; error?: string }
class MiraiRequestError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

async function getKey(): Promise<string> {
  const stored = await storage.getSetting(KEY_SETTING);
  if (!stored) throw new Error("Mirai reseller API key is not configured");
  return decryptToken(stored);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const key = await getKey();
  const response = await fetch(`${MIRAI_BASE_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      "User-Agent": "Store-Mirai-Reseller/1.0",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => ({})) as MiraiResponse<T>;
  if (!response.ok || !body.success) {
    throw new MiraiRequestError(body.message || body.error || `Mirai API request failed (${response.status})`, response.status);
  }
  if (body.data === undefined) throw new Error("Mirai API returned no data");
  return body.data;
}

async function publicRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${MIRAI_PUBLIC_API_URL}${path}`, {
    ...init,
    headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => ({})) as { success?: boolean; data?: T; message?: string; error?: string };
  if (!response.ok || body.success === false) throw new MiraiRequestError(body.message || body.error || `Access request failed (${response.status})`, response.status);
  return (body.data === undefined ? body : body.data) as T;
}

export async function redeemAccessCode(code: string) {
  return publicRequest<{ api_key: string; quota_tokens?: number; expires_at?: string; recovered?: boolean }>("/redeem/new", {
    method: "POST", body: JSON.stringify({ redeem_code: code }),
  });
}

export async function previewAccessCode(code: string) {
  return publicRequest<{ code_prefix?: string; status?: string; package_code?: string; package_name?: string; quota_tokens?: number; duration_seconds?: number; expires_at?: string }>(`/redeem/preview?code=${encodeURIComponent(code)}`);
}

export async function renewAccessCode(code: string, apiKey: string) {
  return publicRequest<{ api_key?: string; quota_before?: number; quota_after?: number; expires_at?: string }>("/redeem/renew", {
    method: "POST", body: JSON.stringify({ redeem_code: code, api_key: apiKey }),
  });
}

export async function checkAccessKey(apiKey: string) {
  return publicRequest<Record<string, unknown>>("/usage/check", {
    method: "POST", body: JSON.stringify({ api_key: apiKey }),
  });
}

export async function proxyPublicApi(path: string, init: RequestInit = {}) {
  const response = await fetch(`${MIRAI_PUBLIC_API_URL}${path}`, init);
  return response;
}

export async function forwardAccessApi(path: string, init: RequestInit = {}) {
  const response = await fetch(`${MIRAI_OPENAI_URL}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      "User-Agent": "Store-Access-Proxy/1.0",
      ...(init.headers || {}),
    },
    signal: init.signal || AbortSignal.timeout(60000),
  });
  return response;
}

// Claude-compatible clients use a root base URL and send /v1/messages.
// Keep that path intact instead of adding the OpenAI /v1 prefix twice.
export async function forwardAnthropicAccessApi(path: string, init: RequestInit = {}) {
  return fetch(`https://api.miraiapi.com${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      "User-Agent": "Store-Access-Proxy/1.0",
      ...(init.headers || {}),
    },
    signal: init.signal || AbortSignal.timeout(60000),
  });
}

/**
 * Fetches an approved upstream installer so the storefront can serve it from
 * its own domain after substituting the public API gateway URL.
 */
export async function forwardAccessInstaller(app: string, query: string) {
  return fetch(`${MIRAI_PUBLIC_API_URL}/mirai/install/${encodeURIComponent(app)}${query}`, {
    headers: {
      Accept: "text/plain, text/x-shellscript, application/octet-stream;q=0.8, */*;q=0.5",
      "User-Agent": "Store-Access-Installer-Proxy/1.0",
    },
    signal: AbortSignal.timeout(30000),
  });
}

export async function getMiraiBalance() {
  return request<{ balance_vnd: number; discount_bps?: number; tier?: string }>("/balance");
}

export interface MiraiCatalogModel {
  model: string;
  ratio: number;
  active?: boolean;
  [key: string]: unknown;
}

export interface MiraiCatalogPackage {
  code: string;
  group?: string;
  name: string;
  quota_tokens?: number;
  duration_seconds?: number;
  models?: string[];
  custom_quantity?: boolean;
  min_quantity?: number;
  max_quantity?: number;
  preset_quantities?: number[];
  daily_limit?: number;
  sold_today?: number;
  remaining_today?: number;
  unlimited?: boolean;
  [key: string]: unknown;
}

export interface MiraiModelCatalog {
  business_day?: string;
  models: MiraiCatalogModel[];
  packages?: MiraiCatalogPackage[];
  stale?: boolean;
  fetched_at?: string;
  [key: string]: unknown;
}

const privatePackageField = /(?:reseller|wholesale|supplier|price|cost|margin|balance|secret|credential|authorization|api[_-]?key|private)/i;
export function publicMiraiPackageMetadata(value: unknown): Record<string, unknown> {
  const sanitize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sanitize);
    if (!item || typeof item !== "object") return item;
    return Object.fromEntries(Object.entries(item).filter(([key]) => !privatePackageField.test(key)).map(([key, nested]) => [key, sanitize(nested)]));
  };
  return sanitize(value) as Record<string, unknown>;
}

let modelCatalogCache: { value: MiraiModelCatalog; at: number; fetchedAt: string } | undefined;
let modelCatalogRequest: Promise<MiraiModelCatalog> | undefined;

function isMiraiModelCatalog(value: unknown): value is MiraiModelCatalog {
  if (!value || typeof value !== "object") return false;
  const catalog = value as Record<string, unknown>;
  if (!Array.isArray(catalog.models) || catalog.models.some(model => {
    if (!model || typeof model !== "object") return true;
    const item = model as Record<string, unknown>;
    return typeof item.model !== "string" || !item.model.trim() || typeof item.ratio !== "number" || !Number.isFinite(item.ratio) || item.ratio < 0 || item.active != null && typeof item.active !== "boolean";
  })) return false;
  if (catalog.packages !== undefined && (!Array.isArray(catalog.packages) || catalog.packages.some(pkg => {
    if (!pkg || typeof pkg !== "object") return true;
    const item = pkg as Record<string, unknown>;
    return typeof item.code !== "string" || !item.code.trim() || typeof item.name !== "string" || !item.name.trim() || item.models != null && (!Array.isArray(item.models) || item.models.some(model => typeof model !== "string"));
  }))) return false;
  return true;
}

// Public upstream catalog. No reseller credential is sent to this endpoint.
// Package membership and BuyBit selling state are still resolved server-side.
export async function getMiraiModelCatalog(): Promise<MiraiModelCatalog> {
  const now = Date.now();
  if (modelCatalogCache && now - modelCatalogCache.at < 15_000) {
    return { ...modelCatalogCache.value, stale: false, fetched_at: modelCatalogCache.fetchedAt };
  }
  if (!modelCatalogRequest) modelCatalogRequest = (async () => {
    try {
      const response = await fetch(MIRAI_PUBLIC_API_URL + "/mirai/catalog", {
        headers: { Accept: "application/json", "User-Agent": "BuyBit-Access-Catalog/1.0" },
        signal: AbortSignal.timeout(15000),
      });
      const payload = await response.json().catch(() => null) as MiraiResponse<MiraiModelCatalog> | null;
      if (!response.ok || !payload?.success || !isMiraiModelCatalog(payload.data)) {
        throw new MiraiRequestError(payload?.message || payload?.error || "Model catalog unavailable", response.status);
      }
      const fetchedAt = new Date().toISOString();
      modelCatalogCache = { value: payload.data, at: Date.now(), fetchedAt };
      return { ...payload.data, stale: false, fetched_at: fetchedAt };
    } catch (error) {
      // A transient upstream outage must not erase the last known ratios and
      // model list from the redeem page. The next successful poll replaces it.
      if (modelCatalogCache) return { ...modelCatalogCache.value, stale: true, fetched_at: modelCatalogCache.fetchedAt };
      throw error;
    }
  })().finally(() => { modelCatalogRequest = undefined; });
  return modelCatalogRequest;
}

export async function getMiraiPackages() {
  return request<MiraiPackage[]>("/packages");
}

let publicPackageCache: { value: MiraiPackage[]; at: number } | undefined;
let publicPackageRequest: Promise<MiraiPackage[]> | undefined;
/** Customer catalog reads may use stale data during a short reseller outage. */
export async function getMiraiPackagesForAccessCatalog(): Promise<{ packages: MiraiPackage[]; stale: boolean; fetchedAt: string | null }> {
  if (publicPackageCache && Date.now() - publicPackageCache.at < 15_000) {
    return { packages: publicPackageCache.value, stale: false, fetchedAt: new Date(publicPackageCache.at).toISOString() };
  }
  if (!publicPackageRequest) publicPackageRequest = getMiraiPackages().then(packages => {
    publicPackageCache = { value: packages, at: Date.now() };
    return packages;
  }).finally(() => { publicPackageRequest = undefined; });
  try {
    const packages = await publicPackageRequest;
    return { packages, stale: false, fetchedAt: new Date(publicPackageCache?.at || Date.now()).toISOString() };
  } catch (error) {
    if (publicPackageCache) return { packages: publicPackageCache.value, stale: true, fetchedAt: new Date(publicPackageCache.at).toISOString() };
    throw error;
  }
}

export async function saveMiraiApiKey(apiKey: string) {
  await storage.setSetting(KEY_SETTING, encryptToken(apiKey.trim()));
}

export async function clearMiraiApiKey() {
  await storage.setSetting(KEY_SETTING, "");
}

export async function miraiConfigured() {
  return Boolean(await storage.getSetting(KEY_SETTING));
}

export async function purchaseMiraiPackage(params: {
  externalOrderId: string;
  packageCode: string;
  quantity: number;
  idempotencyKey: string;
}) {
  const body = JSON.stringify({
    external_order_id: params.externalOrderId,
    package_code: params.packageCode,
    quantity: params.quantity,
  });
  const orderRequest = () => request<{ status: string; redeem_codes?: string[]; redeem_code?: string }>("/orders", {
      method: "POST",
      body,
      headers: { "Idempotency-Key": params.idempotencyKey },
    });
  try {
    return await orderRequest();
  } catch (error) {
    // A timeout can happen after Mirai has charged the wallet. The lookup is
    // safe and returns the original codes without creating another order.
    if (error instanceof TypeError || error instanceof MiraiRequestError && (error.status === undefined || error.status >= 500) || /timeout|fetch failed|network/i.test(String(error))) {
      try {
        return await orderRequest();
      } catch {
        return request<{ status: string; redeem_codes?: string[]; redeem_code?: string }>(`/orders/${encodeURIComponent(params.externalOrderId)}`);
      }
    }
    throw error;
  }
}

export function miraiCodes(data: { redeem_codes?: string[]; redeem_code?: string }) {
  return Array.isArray(data.redeem_codes) && data.redeem_codes.length > 0
    ? data.redeem_codes
    : data.redeem_code ? [data.redeem_code] : [];
}

export function providerStock(
  balanceVnd: number,
  unitPriceVnd: number,
  options: { remainingToday?: number; unlimited?: boolean; active?: boolean } = {},
) {
  // A provider-side disabled package must never be sellable, even if there is
  // still enough reseller balance for it.
  if (options.active === false) return 0;

  const price = Number(unitPriceVnd);
  const balance = Number(balanceVnd);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(balance) || balance <= 0) return 0;

  // Mirai permits up to 10,000 units per order. This also prevents an
  // unexpectedly large wallet balance from becoming an unsafe storefront stock value.
  const affordable = Math.min(10000, Math.floor(Math.max(0, balance) / price));
  if (affordable <= 0 || options.unlimited) return affordable;

  // `remaining_today` only caps daily-limited packages. An absent value means
  // Mirai did not publish a daily cap, so balance remains the source of truth.
  if (options.remainingToday === undefined || options.remainingToday === null) return affordable;
  const remaining = Number(options.remainingToday);
  if (!Number.isFinite(remaining)) return affordable;
  return Math.min(affordable, Math.max(0, Math.floor(remaining)));
}

export function miraiPackageStock(balanceVnd: number, pkg: MiraiPackage) {
  return providerStock(balanceVnd, pkg.reseller_price_vnd, {
    remainingToday: pkg.remaining_today,
    unlimited: pkg.unlimited,
    // Live catalogs commonly omit these flags. If Mirai supplies one, false
    // takes precedence and removes the product from customer availability.
    active: pkg.active ?? pkg.enabled ?? pkg.available,
  });
}

export function newProviderIdempotencyKey() {
  return `store-${randomUUID()}`;
}

const translations: Record<string, string> = {
  "\u0054\u0072\u0075\u006e\u0067 \u0051\u0075\u1ed1\u0063": "Chinese",
  "\u004b\u0068\u00f4\u006e\u0067 \u0067\u0069\u1edb\u0069 \u0068\u1ea1\u006e": "Unlimited",
  "\u0074\u0068\u00e1\u006e\u0067": "month",
  "\u006e\u0067\u00e0\u0079": "days",
  "\u0047\u00f3\u0069": "Package",
};

export function translateMiraiLabel(value?: string) {
  if (!value) return "";
  let translated = value;
  for (const [from, to] of Object.entries(translations)) translated = translated.replaceAll(from, to);
  return translated.replace(/\s+/g, " ").trim();
}

export function providerProductName(pkg: { name: string }) {
  return translateMiraiLabel(pkg.name);
}

export function providerCategory(group?: string) {
  const label = translateMiraiLabel(group);
  return label && label.toLowerCase() !== "mirai" ? label : "AI Access";
}

export function providerDefaultPrice(pkg: MiraiPackage, vndPerUsd: number) {
  const vnd = Number(pkg.reseller_price_vnd || pkg.retail_price_vnd || 0);
  if (!Number.isFinite(vnd) || vnd <= 0 || !Number.isFinite(vndPerUsd) || vndPerUsd <= 0) return 0.01;
  return Math.max(0.01, Math.round((vnd / vndPerUsd) * 100) / 100);
}

export function providerDescription(pkg: MiraiPackage) {
  const quota = pkg.unlimited ? "Unlimited quota" : pkg.quota_tokens ? `${pkg.quota_tokens.toLocaleString()} tokens` : "Included API quota";
  const days = pkg.duration_seconds ? Math.round(pkg.duration_seconds / 86400) : 0;
  const duration = days ? `${days} day${days === 1 ? "" : "s"}` : "provider-defined duration";
  const models = pkg.models?.length ? `\n\nIncluded models: ${pkg.models.join(", ")}.` : "";
  return `${providerProductName(pkg)} provides ${quota} for ${duration}.${models}\n\nRedeem the delivered access code on the Developer Access page to create a new API key or add access to an existing key.`;
}

export function isMiraiProduct(product: Product) {
  return product.fulfillmentProvider === "mirai" && Boolean(product.providerPackageCode);
}
