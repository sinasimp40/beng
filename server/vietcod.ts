import { createHash, randomUUID } from "node:crypto";
import { decryptToken, encryptToken } from "./services/databaseBackupService";
import { storage } from "./storage";
import type { Product } from "@shared/schema";

const RESELLER_URL = "https://vietcod.com/api/reseller/v1";
const USAGE_URL = "https://usage.vietcod.com/api/usage";
const GATEWAY_ORIGIN = "https://router.vietcod.com";
const GATEWAY_URL = GATEWAY_ORIGIN + "/v1";
const KEY_SETTING = "vietcod_reseller_api_key";
const SEP = "::";

export type VietcodProtocol = "responses" | "messages" | "chat-completions" | "videos" | "images" | "unknown";

// These are the product/endpoint combinations verified through VietCod's
// sandbox order response. They are used only as a compatibility fallback when
// an older order did not persist the endpoint returned by VietCod.
const VERIFIED_PRODUCT_PROTOCOLS: Record<string, { endpoint: string; protocol: VietcodProtocol }> = {
  "vietcod-api-bear-pack": { endpoint: "/v1/chat/completions", protocol: "chat-completions" },
  "cg-claude-opus-48": { endpoint: "/v1/messages", protocol: "messages" },
  "cg-api-key-codex": { endpoint: "/v1/responses", protocol: "responses" },
  "cg-api-key-video-muse": { endpoint: "/v1/videos/generations", protocol: "videos" },
  "cg-api-key-image-studio": { endpoint: "/v1/images/generations", protocol: "images" },
  "cg-api-key-deepseek": { endpoint: "/v1/chat/completions", protocol: "chat-completions" },
  "hotro-api-gemini-flash-3-8": { endpoint: "/v1/chat/completions", protocol: "chat-completions" },
};

export interface VietcodPackage {
  code: string; productId: string; packageId?: string; name: string; productName?: string;
  description?: string; group?: string; priceVnd: number; priceUsd?: number; models: string[];
  durationSeconds?: number; period?: string; dailyVnd?: number; active?: boolean;
  enabled?: boolean; available?: boolean; [key: string]: unknown;
}
export interface VietcodBalance { balanceVnd: number; balanceUsd?: number; raw: Record<string, unknown>; }
export interface VietcodCatalog { packages: VietcodPackage[]; stale?: boolean; fetchedAt?: string; }
export interface VietcodCredentials {
  apiKey: string; baseUrl?: string; endpoint?: string; models: string[];
  deliveryTabs: { id?: string; title?: string; content?: string }[];
}
export interface VietcodSetupProfile {
  productId?: string; packageId?: string; productName?: string;
  models: string[]; endpoint?: string; protocol: VietcodProtocol;
}
export interface VietcodOrderResult {
  status: string; orderNo?: string; credentials?: VietcodCredentials; expiresAt?: string | number;
  setup?: VietcodSetupProfile; isSandbox: boolean; raw: Record<string, unknown>;
}
export interface VietcodQuote {
  productId: string; packageId?: string; priceVnd?: number; priceUsd?: number;
  balanceVnd?: number; sufficientBalance?: boolean; inStock?: boolean;
}
class VietcodRequestError extends Error { constructor(message: string, readonly status?: number) { super(message); } }

async function getKey(): Promise<string> {
  const stored = await storage.getSetting(KEY_SETTING);
  if (!stored) throw new Error("VietCod reseller API key is not configured");
  return decryptToken(stored);
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function unwrap(value: unknown): Record<string, unknown> {
  const root = record(value);
  if (root.success === false) return root;
  const data = record(root.data);
  return Object.keys(data).length ? { ...data, ...(root.success === undefined ? {} : { success: root.success }) } : root;
}
async function request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const key = await getKey();
  const response = await fetch(RESELLER_URL + path, {
    ...init, redirect: "error",
    headers: {
      Authorization: "Bearer " + key, Accept: "application/json",
      "User-Agent": "BuyBit-VietCod-Reseller/1.0",
      ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers || {}),
    },
    signal: init.signal || AbortSignal.timeout(15000),
  });
  const body = unwrap(await response.json().catch(() => ({})));
  if (!response.ok || body.success === false) {
    const detail = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : "";
    throw new VietcodRequestError(detail || "Reseller request failed (" + response.status + ")", response.status);
  }
  return body;
}
function numberFrom(value: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    if (value[key] === null || value[key] === undefined || value[key] === "") continue;
    const result = Number(value[key]); if (Number.isFinite(result)) return result;
  }
  return undefined;
}
function stringFrom(value: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) if (typeof value[key] === "string" && value[key].trim()) return String(value[key]).trim();
  return undefined;
}
function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(item => typeof item === "string" ? [item] : Array.isArray(item) ? stringList(item) : []).map(item => item.trim()).filter(Boolean);
  return typeof value === "string" ? value.split(/[,\n]/).map(item => item.trim()).filter(Boolean) : [];
}
function days(period?: string): number { const match = String(period || "").match(/(\d+)\s*d/i); return match ? Math.max(1, Number(match[1])) : 1; }
function isGenericModelLabel(value: string): boolean { const normalized = value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase(); return ["tat ca model", "all model", "all models", "none", "null", "undefined"].includes(normalized); }
function usableModels(values: unknown[]): string[] { return [...new Set(values.flatMap(value => stringList(value)).filter(item => !isGenericModelLabel(item) && /^[A-Za-z][A-Za-z0-9._:-]{1,159}$/.test(item)))]; }
function modelsFrom(...values: unknown[]): string[] {
  const result = new Set<string>();
  for (const value of values) {
    for (const item of stringList(value)) {
      if (!isGenericModelLabel(item) && /^[A-Za-z][A-Za-z0-9._:-]{1,159}$/.test(item)) result.add(item);
    }
    if (typeof value === "string") {
      for (const match of value.matchAll(/(?:<code[^>]*>)([A-Za-z][A-Za-z0-9._:-]{1,159})(?:<\/code>)/gi)) {
        if (!isGenericModelLabel(match[1])) result.add(match[1]);
      }
      for (const match of value.matchAll(/\b(?:gpt|claude|gemini|deepseek|muse|codex|fable|sonnet|opus|haiku)[A-Za-z0-9._:-]*/gi)) {
        if (!isGenericModelLabel(match[0])) result.add(match[0]);
      }
    }
  }
  return [...result];
}

function endpointPath(value?: string): string | undefined {
  if (!value) return undefined;
  let path: string | undefined;
  try {
    const parsed = new URL(value);
    path = parsed.pathname || undefined;
  } catch {
    path = value.trim().split("?", 1)[0];
  }
  return path && /^\/v1\/(?:responses|messages|chat\/completions|videos\/generations|images\/generations)$/i.test(path)
    ? path
    : undefined;
}

function protocolFromEndpoint(endpoint?: string): VietcodProtocol | undefined {
  const path = endpointPath(endpoint)?.toLowerCase();
  if (!path) return undefined;
  if (path.endsWith("/responses")) return "responses";
  if (path.endsWith("/messages")) return "messages";
  if (path.endsWith("/chat/completions")) return "chat-completions";
  if (path.endsWith("/videos/generations")) return "videos";
  if (path.endsWith("/images/generations")) return "images";
  return undefined;
}

function protocolFromModels(models: string[]): { endpoint: string; protocol: VietcodProtocol } | undefined {
  const values = new Set(models.map(model => model.toLowerCase()));
  if (values.has("codex-6")) return VERIFIED_PRODUCT_PROTOCOLS["cg-api-key-codex"];
  if (values.has("muse-video")) return VERIFIED_PRODUCT_PROTOCOLS["cg-api-key-video-muse"];
  if (values.has("muse-image")) return VERIFIED_PRODUCT_PROTOCOLS["cg-api-key-image-studio"];
  if (values.has("deepseek-v4.1")) return VERIFIED_PRODUCT_PROTOCOLS["cg-api-key-deepseek"];
  if (values.has("gemini-3.8-flash-high") || values.has("gemini-3.8-flash-medium") || values.has("gemini-3.8-flash-low")) {
    return VERIFIED_PRODUCT_PROTOCOLS["hotro-api-gemini-flash-3-8"];
  }
  if (values.has("claude-fable") && values.has("claude-opus") && values.has("claude-sonnet")) {
    return VERIFIED_PRODUCT_PROTOCOLS["cg-claude-opus-48"];
  }
  if (values.has("gpt-6.2-sol") && values.has("claude-fable-5-2") && values.has("gemini-4-neon")) {
    return VERIFIED_PRODUCT_PROTOCOLS["vietcod-api-bear-pack"];
  }
  return undefined;
}

export function deriveVietcodSetupProfile(input: {
  productId?: string; packageId?: string; productName?: string;
  models?: unknown; endpoint?: string;
}): VietcodSetupProfile {
  const models = modelsFrom(input.models);
  const hint = typeof input.productName === "string" ? input.productName : "";
  if (!models.length && (input.productId === "cg-api-key-deepseek" || /deepseek/i.test(hint))) models.push("deepseek-v4.1");
  const known = (input.productId && VERIFIED_PRODUCT_PROTOCOLS[input.productId]) || protocolFromModels(models) || (/deepseek/i.test(hint) ? VERIFIED_PRODUCT_PROTOCOLS["cg-api-key-deepseek"] : undefined);
  const endpoint = endpointPath(input.endpoint) || known?.endpoint;
  const protocol = protocolFromEndpoint(endpoint) || known?.protocol || "unknown";
  return {
    ...(input.productId ? { productId: input.productId } : {}),
    ...(input.packageId ? { packageId: input.packageId } : {}),
    ...(input.productName ? { productName: input.productName } : {}),
    models,
    ...(endpoint ? { endpoint } : {}),
    protocol,
  };
}

export function parseVietcodSetupProfile(raw?: string | null): VietcodSetupProfile | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) return deriveVietcodSetupProfile({ models: value });
    if (!value || typeof value !== "object") return undefined;
    const source = value as Record<string, unknown>;
    return deriveVietcodSetupProfile({
      productId: typeof source.productId === "string" ? source.productId : undefined,
      packageId: typeof source.packageId === "string" ? source.packageId : undefined,
      productName: typeof source.productName === "string" ? source.productName : undefined,
      models: source.models,
      endpoint: typeof source.endpoint === "string" ? source.endpoint : undefined,
    });
  } catch {
    return undefined;
  }
}

export function vietcodPublicSetup(profile: VietcodSetupProfile | undefined, liveModels: string[] = []): {
  models: string[]; endpoint?: string; protocol: VietcodProtocol;
} | undefined {
  if (!profile && !liveModels.length) return undefined;
  const derived = profile || deriveVietcodSetupProfile({ models: liveModels });
  // A purchased order's model list is the exact product contract. The live
  // usage service can expose aliases or a partial allow-list, so it must not
  // overwrite the product-specific Quick Setup mapping.
  const models = derived.models.length ? derived.models : liveModels;
  return {
    models,
    ...(derived.endpoint ? { endpoint: derived.endpoint } : {}),
    protocol: derived.protocol,
  };
}
function encodeCode(productId: string, packageId?: string, custom?: { period?: string; dailyVnd?: number }): string {
  if (packageId) return productId + SEP + packageId;
  if (custom?.period && custom.dailyVnd) return productId + SEP + "custom:" + custom.period + ":" + custom.dailyVnd;
  return productId;
}
function decodeCode(code: string): { productId: string; packageId?: string; period?: string; dailyVnd?: number } {
  const index = code.indexOf(SEP); if (index < 0) return { productId: code };
  const productId = code.slice(0, index); const suffix = code.slice(index + SEP.length);
  const custom = suffix.match(/^custom:([A-Za-z0-9]+):(\d+(?:\.\d+)?)$/);
  return custom ? { productId, period: custom[1], dailyVnd: Number(custom[2]) } : { productId, packageId: suffix || undefined };
}
type ProductContext = {
  productId: string; productName?: string; description?: string; group?: string; active?: boolean;
  priceUsd?: number; priceVnd?: number; models?: string[]; builder?: Record<string, unknown>;
};
function normalizePackage(value: unknown, context?: ProductContext, rate = 26000): VietcodPackage | null {
  const item = record(value);
  const productId = stringFrom(item, ["product_id", "productId"]) || context?.productId;
  if (!productId) return null;
  const packageId = stringFrom(item, ["package_id", "packageId"]);
  const productName = context?.productName || stringFrom(item, ["product_name_en", "name_en", "product_name", "productName"]);
  const packageName = stringFrom(item, ["package_name_en", "package_name", "name_en", "name", "title"]) || productName;
  if (!packageName) return null;
  const builder = context?.builder || record(item.builder);
  const period = stringFrom(item, ["period"]) ||
    (Array.isArray(builder.allowed_days) && typeof builder.allowed_days[0] === "string" ? builder.allowed_days[0] : undefined) ||
    (numberFrom(item, ["duration_days"]) ? String(numberFrom(item, ["duration_days"])) + "D" : undefined);
  const dailyVnd = numberFrom(item, ["daily_vnd", "default_vnd"]) || numberFrom(builder, ["default_vnd", "min_vnd"]);
  const priceUsd = numberFrom(item, ["reseller_price_usd", "price_usd", "wholesale_price_usd", "usd_price"]) ?? context?.priceUsd;
  const directVnd = numberFrom(item, ["reseller_price_vnd", "price_vnd", "wholesale_price_vnd", "retail_price_vnd", "vnd_price"]) ?? context?.priceVnd;
  const priceVnd = directVnd ?? (priceUsd !== undefined ? priceUsd * rate : dailyVnd ? dailyVnd * days(period) : undefined);
  if (!Number.isFinite(priceVnd) || Number(priceVnd) <= 0) return null;
  const flags = [context?.active, typeof item.active === "boolean" ? item.active : undefined, typeof item.enabled === "boolean" ? item.enabled : undefined, typeof item.available === "boolean" ? item.available : undefined, typeof item.in_stock === "boolean" ? item.in_stock : undefined].filter((item): item is boolean => item !== undefined);
  const active = flags.length ? flags.every(Boolean) : undefined;
  const models = modelsFrom(item.models, item.model_ids, item.available_models, item.model_alias, item.model, context?.models, context?.description, item.description_en, item.description);
  const code = encodeCode(productId, packageId, packageId ? undefined : { period, dailyVnd });
  const name = packageId && productName && packageName !== productName ? productName + " · " + packageName : packageName;
  const duration = numberFrom(item, ["duration_days"]) || (period ? days(period) : undefined);
  return {
    ...item, code, productId, packageId, productName, name,
    description: stringFrom(item, ["description_en", "description", "detail"]) || context?.description,
    group: stringFrom(item, ["group", "category", "family", "vendor"]) || context?.group,
    priceVnd: Number(priceVnd), priceUsd, models,
    durationSeconds: numberFrom(item, ["duration_seconds", "durationSeconds"]) ?? (duration ? duration * 86400 : undefined),
    period, dailyVnd, active,
    enabled: typeof item.enabled === "boolean" ? item.enabled : undefined,
    available: typeof item.available === "boolean" ? item.available : typeof item.in_stock === "boolean" ? item.in_stock : undefined,
  };
}
export function normalizeVietcodCatalog(body: Record<string, unknown>, rate = 26000): VietcodPackage[] {
  const products = Array.isArray(body.products) ? body.products : Array.isArray(body.items) ? body.items : [];
  const result: VietcodPackage[] = [];
  for (const raw of products) {
    const product = record(raw); const productId = stringFrom(product, ["product_id", "productId", "id"]); if (!productId) continue;
    const context: ProductContext = {
      productId,
      productName: stringFrom(product, ["product_name_en", "name_en", "product_name", "name", "title"]),
      description: stringFrom(product, ["description_en", "description", "detail"]),
      group: stringFrom(product, ["product_type", "category", "group", "vendor"]),
      active: typeof product.in_stock === "boolean" ? product.in_stock : typeof product.active === "boolean" ? product.active : undefined,
      priceUsd: numberFrom(product, ["starting_price_usd", "price_usd"]),
      priceVnd: numberFrom(product, ["starting_price_vnd", "retail_price_vnd", "price_vnd"]),
      models: modelsFrom(product.models, product.model_alias), builder: record(product.builder),
    };
    const nested = Array.isArray(product.packages) ? product.packages : [];
    if (nested.length) for (const item of nested) {
      const normalized = normalizePackage({ ...record(item), product_id: productId }, context, rate); if (normalized) result.push(normalized);
    } else {
      const normalized = normalizePackage(product, context, rate); if (normalized) result.push(normalized);
    }
  }
  return result;
}

export async function getVietcodBalance(): Promise<VietcodBalance> {
  const body = await request("/me"); const account = record(body.account); const wallet = record(body.wallet || body.balance);
  const source = Object.keys(account).length ? account : Object.keys(wallet).length ? wallet : body;
  const balanceVnd = numberFrom(source, ["balance_vnd", "wallet_balance_vnd", "vnd_balance", "balance"]);
  if (balanceVnd === undefined || balanceVnd < 0) throw new VietcodRequestError("Reseller balance response was invalid");
  return { balanceVnd, balanceUsd: numberFrom(source, ["balance_usd", "wallet_balance_usd", "usd_balance"]), raw: body };
}
export async function getVietcodCatalog(): Promise<VietcodCatalog> {
  const body = await request("/catalog"); const rate = numberFrom(body, ["exchange_rate"]) || 26000;
  const packages = [...new Map(normalizeVietcodCatalog(body, rate).map(item => [item.code, item])).values()];
  if (!packages.length) throw new VietcodRequestError("Reseller catalog returned no usable packages");
  return { packages, stale: false, fetchedAt: new Date().toISOString() };
}
export async function saveVietcodApiKey(apiKey: string) { await storage.setSetting(KEY_SETTING, encryptToken(apiKey.trim())); }
export async function clearVietcodApiKey() { await storage.setSetting(KEY_SETTING, ""); }
export async function vietcodConfigured() { return Boolean(await storage.getSetting(KEY_SETTING)); }
export function vietcodPackageStock(balanceVnd: number, pkg: VietcodPackage, rate = 26000): number {
  const active = pkg.active ?? pkg.enabled ?? pkg.available; if (active === false) return 0;
  const price = Number(pkg.priceVnd || Number(pkg.priceUsd) * rate); const balance = Number(balanceVnd);
  return !Number.isFinite(price) || price <= 0 || !Number.isFinite(balance) || balance <= 0 ? 0 : Math.min(10000, Math.floor(balance / price));
}
export function vietcodDefaultPrice(pkg: VietcodPackage, rate = 26000): number {
  const usd = Number(pkg.priceUsd) || Number(pkg.priceVnd) / rate;
  return Number.isFinite(usd) && usd > 0 ? Math.max(0.01, Math.round(usd * 100) / 100) : 0.01;
}
export function normalizeVietcodDescription(description: string): string {
  return description
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:div|p|li|ul|ol|section|article|h[1-6]|tr|table)\s*>/gi, "\n")
    .replace(/<(?:div|p|li|ul|ol|section|article|h[1-6]|tr|table)\b[^>]*>/gi, "\n")
    .replace(/<\/(?:code|span|a|strong|b|em)\s*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/https?:\/\/router\.vietcod\.com\/v1\/?/gi, "the BuyBit API gateway")
    .replace(/https?:\/\/[^\s<>()]*vietcod\.com[^\s<>()]*/gi, "the BuyBit API gateway")
    .replace(/\brouter\.vietcod\.com\/v1\/?/gi, "the BuyBit API gateway")
    .replace(/\b(?:router|usage|api)\.vietcod\.com\b/gi, "the BuyBit API gateway")
    .replace(/&(#x[\da-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (entity, value: string) => {
      if (value[0] === "#") {
        const point = value[1]?.toLowerCase() === "x"
          ? Number.parseInt(value.slice(2), 16)
          : Number.parseInt(value.slice(1), 10);
        return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : "\uFFFD";
      }
      const namedEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
      return namedEntities[value.toLowerCase()] ?? entity;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
export function vietcodProductDescription(pkg: VietcodPackage): string {
  const models = pkg.models.length ? "\n\nIncluded models: " + pkg.models.join(", ") + "." : "";
  const duration = pkg.period ? "\n\nPlan duration: " + pkg.period + "." : "";
  const description = normalizeVietcodDescription(pkg.description || pkg.name);
  return description + models + duration + "\n\nYour delivered API key uses the BuyBit API gateway. Configure it from the Developer Access page.";
}
export function vietcodProductName(pkg: VietcodPackage): string { return pkg.name.replace(/\s+/g, " ").trim(); }
export function vietcodCategory(pkg: VietcodPackage): string { return pkg.group?.trim() || "AI Access"; }
export function isVietcodProduct(product: Pick<Product, "fulfillmentProvider" | "providerPackageCode">): boolean { return product.fulfillmentProvider === "vietcod" && Boolean(product.providerPackageCode); }
export function isManagedProviderProduct(product: Pick<Product, "fulfillmentProvider" | "providerPackageCode">): boolean { return Boolean(product.providerPackageCode) && ["mirai", "vietcod"].includes(String(product.fulfillmentProvider)); }

export async function quoteVietcodPackage(params: { packageCode: string; quantity: number }): Promise<VietcodQuote> {
  const response = await request("/quote", { method: "POST", body: JSON.stringify(buildVietcodOrderPayload(params.packageCode, params.quantity, "buybit-availability-check")) });
  const quote = record(response.quote || response.data || response); const decoded = decodeCode(params.packageCode);
  return {
    productId: stringFrom(quote, ["product_id", "productId"]) || decoded.productId,
    packageId: stringFrom(quote, ["package_id", "packageId"]) || decoded.packageId,
    priceVnd: numberFrom(quote, ["price_vnd", "retail_price_vnd", "reseller_price_vnd"]),
    priceUsd: numberFrom(quote, ["price_usd", "reseller_price_usd"]),
    balanceVnd: numberFrom(quote, ["balance_vnd", "wallet_balance_vnd"]),
    sufficientBalance: typeof quote.sufficient_balance === "boolean" ? quote.sufficient_balance : typeof quote.sufficientBalance === "boolean" ? quote.sufficientBalance : undefined,
    inStock: typeof quote.in_stock === "boolean" ? quote.in_stock : undefined,
  };
}
export async function purchaseVietcodPackage(params: { externalOrderId: string; packageCode: string; quantity: number; idempotencyKey: string }): Promise<VietcodOrderResult> {
  const response = await request("/orders", { method: "POST", body: JSON.stringify(buildVietcodOrderPayload(params.packageCode, params.quantity, params.externalOrderId)), headers: { "Idempotency-Key": params.idempotencyKey } });
  return normalizeVietcodOrder(response);
}
export async function getVietcodOrder(orderNo: string): Promise<VietcodOrderResult> { return normalizeVietcodOrder(await request("/orders/" + encodeURIComponent(orderNo))); }
export async function getVietcodOrderUsage(orderNo: string): Promise<Record<string, unknown>> { return await request("/orders/" + encodeURIComponent(orderNo) + "/usage"); }
function keyFromDeliveryText(source: Record<string, unknown>, tabs: unknown[]): string | undefined {
  const texts = [source.delivery, source.delivery_info, source.delivery_text, source.delivery_content,
    source.deliveryInfo, source.deliveryText, ...tabs.map(tab => record(tab).content)];
  const keys = new Set<string>();
  for (const text of texts) {
    if (typeof text !== "string") continue;
    for (const match of text.matchAll(/^[ \t]*api_key[ \t]*=[ \t]*(["'])((?:pmv_|sk-)[A-Za-z0-9_-]{12,})\1[ \t]*\r?$/gim)) {
      keys.add(match[2]);
    }
  }
  return keys.size === 1 ? [...keys][0] : undefined;
}
export function normalizeVietcodOrder(body: Record<string, unknown>): VietcodOrderResult {
  const root = unwrap(body);
  const result = record(root.result);
  const order = record(root.order);
  // Reseller responses can place the order state and credentials in sibling
  // envelopes. Merge them so valid issued keys are not lost when `order` is
  // nested beside `credentials` or returned in a `result` object.
  const source = { ...root, ...result, ...order };
  const credentials = {
    ...record(root.credentials),
    ...record(result.credentials),
    ...record(order.credentials),
  };
  const tabs = Array.isArray(source.delivery_tabs) ? source.delivery_tabs : Array.isArray(source.deliveryTabs) ? source.deliveryTabs : [];
  const apiKey = stringFrom(credentials, ["api_key", "apiKey", "key"])
    || stringFrom(source, ["api_key", "apiKey"])
    || keyFromDeliveryText(source, tabs);
  const productId = stringFrom(source, ["product_id", "productId"]);
  const packageId = stringFrom(source, ["package_id", "packageId"]);
  const productName = stringFrom(source, ["product_name_en", "productName", "product_name"]);
  const endpoint = stringFrom(credentials, ["endpoint"]) || stringFrom(source, ["endpoint"]);
  const models = modelsFrom(credentials.models, credentials.model, source.models, source.allowed_models);
  const setup = deriveVietcodSetupProfile({ productId, packageId, productName, models, endpoint });
  return {
    status: stringFrom(source, ["status", "order_status"]) || "pending",
    orderNo: stringFrom(source, ["order_no", "orderNo", "id"]), expiresAt: source.expires_at as string | number | undefined ?? source.expiresAt as string | number | undefined,
    isSandbox: source.is_sandbox === true || source.sandbox === true || root.sandbox === true,
    credentials: apiKey ? {
      apiKey, baseUrl: stringFrom(credentials, ["base_url", "baseUrl"]) || stringFrom(source, ["base_url", "baseUrl"]), endpoint,
      models,
      deliveryTabs: tabs.map(tab => { const item = record(tab); return { id: stringFrom(item, ["id"]), title: stringFrom(item, ["title"]), content: stringFrom(item, ["content"]) }; }),
    } : undefined,
    setup,
    raw: source,
  };
}
const VIETCOD_SUCCESS_STATUSES = new Set(["complete", "completed", "fulfilled", "success", "successful", "issued", "processing-complete"]);
export function isVietcodOrderDeliverable(order: Pick<VietcodOrderResult, "status" | "credentials" | "isSandbox">): boolean {
  if (order.isSandbox) return false;
  const normalizedStatus = order.status.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-");
  return VIETCOD_SUCCESS_STATUSES.has(normalizedStatus) && Boolean(order.credentials?.apiKey.trim());
}
export function vietcodKeyHash(apiKey: string): string { return createHash("sha256").update(apiKey.trim()).digest("hex"); }
function safeHistory(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(item => { const source = record(item); return {
    created_at: source.created_at ?? source.createdAt ?? source.timestamp, model: typeof source.model === "string" ? source.model : undefined,
    status: typeof source.status === "string" ? source.status : undefined, error_code: typeof source.error_code === "string" ? source.error_code : undefined,
    prompt_tokens: numberFrom(source, ["prompt_tokens", "promptTokens", "input_tokens"]), completion_tokens: numberFrom(source, ["completion_tokens", "completionTokens", "output_tokens"]),
    total_tokens: numberFrom(source, ["total_tokens", "totalTokens", "tokens"]), quota: numberFrom(source, ["quota", "cost", "cost_usd"]), cost_usd: numberFrom(source, ["cost", "cost_usd"]),
  }; });
}
export function normalizeVietcodUsage(data: Record<string, unknown>, apiKey: string, storedSetup?: VietcodSetupProfile): Record<string, unknown> {
  const quota = record(data.quotaOverview);
  const items = safeHistory(data.recentRequests);
  const totalRequests = numberFrom(data, ["totalRequests"]);
  const totalQuota = numberFrom(quota, ["totalQuota"]);
  const totalUsed = numberFrom(quota, ["totalUsedTokens"]);
  const remaining = numberFrom(quota, ["remainingTokens"]);
  const liveModels = usableModels([data.allowedModels, data.customerModel, ...(Array.isArray(data.recentRequests) ? data.recentRequests.map(item => record(item).model) : [])]);
  const usageHint = [data.planName, data.customerModel, data.productName].filter(value => typeof value === "string").join(" ");
  const inferredSetup = storedSetup || deriveVietcodSetupProfile({ productName: usageHint, models: liveModels });
  const setup = vietcodPublicSetup(inferredSetup, liveModels);
  return {
    provider: "unlimited", state: data.isActive === true ? "active" : "inactive", status: data.isActive === true ? "active" : "inactive",
    plan: stringFrom(data, ["planName"]), expires_at: data.expiresAt,
    quota_total: totalQuota, quota_remaining: remaining, unlimited: quota.isUnlimitedAll === true,
    requests_24h: undefined, total_requests: totalRequests, hide_requests_log: data.hideRequestsLog === true,
    models: liveModels.length ? liveModels : storedSetup?.models || [],
    ...(setup ? { setup } : {}),
    items, key: apiKey.slice(0, 7) + "****" + apiKey.slice(-4),
    history_total_tokens: totalUsed, customer_model: stringFrom(data, ["customerModel"]),
  };
}
export async function checkVietcodKey(apiKey: string, storedSetup?: VietcodSetupProfile): Promise<Record<string, unknown>> {
  const response = await fetch(USAGE_URL + "?key=" + encodeURIComponent(apiKey.trim()), {
    headers: { Accept: "application/json", "User-Agent": "BuyBit-Usage-Check/1.0" }, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  const body = record(await response.json().catch(() => null));
  const data = record(body.data);
  if (!response.ok || body.success !== true || !Object.keys(data).length) {
    throw new Error(typeof body.error === "string" ? body.error : "This API key could not be checked by the usage service.");
  }
  return normalizeVietcodUsage(data, apiKey, storedSetup);
}

// Customer delivery deliberately contains only the credential. Models,
// endpoint compatibility, and expiry stay in the protected order metadata and
// are used by the BuyBit Quick Setup flow after the key is checked.
export function vietcodDeliveryText(apiKey: string): string { return apiKey.trim(); }
export function buildVietcodOrderPayload(packageCode: string, quantity: number, externalRef: string): Record<string, unknown> {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) throw new Error("Invalid package quantity");
  if (!externalRef.trim() || externalRef.length > 200) throw new Error("Invalid external reference");
  const decoded = decodeCode(packageCode);
  if (!decoded.productId || decoded.productId.length > 200) throw new Error("Invalid package code");
  return { product_id: decoded.productId, ...(decoded.packageId ? { package_id: decoded.packageId } : {}), ...(decoded.dailyVnd ? { daily_vnd: decoded.dailyVnd } : {}), ...(decoded.period ? { period: decoded.period } : {}), quantity, external_ref: externalRef };
}

export function safeVietcodPath(path: string): string {
  const parts = path.split("?", 2); const pathname = parts[0];
  if (!pathname.startsWith("/") || pathname.startsWith("//") || /\\|\.\.|%2e|%2f|%5c|[\u0000-\u001f]/i.test(pathname)) throw new Error("Invalid API path");
  return parts[1] === undefined ? pathname : pathname + "?" + parts[1];
}
export async function forwardVietcodApi(path: string, init: RequestInit = {}) {
  return fetch(GATEWAY_URL + safeVietcodPath(path), { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000) });
}
export async function forwardVietcodAnthropicApi(path: string, init: RequestInit = {}) {
  const value = safeVietcodPath(path);
  return fetch(GATEWAY_ORIGIN + value, { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000) });
}
export async function getVietcodGatewayStatus(): Promise<{ status: "operational" | "degraded" | "down" | "unconfigured"; message: string; configured: boolean }> {
  if (!await vietcodConfigured()) return { status: "unconfigured", message: "Unlimited AI access is not configured", configured: false };
  try {
    const response = await fetch(GATEWAY_URL + "/models", { headers: { Accept: "application/json", "User-Agent": "BuyBit-Status-Check/1.0" }, redirect: "error", signal: AbortSignal.timeout(5000) });
    const body = await response.json().catch(() => null);
    if (response.status === 429) return { status: "degraded", message: "Unlimited AI access is rate-limited", configured: true };
    if (response.status >= 500 || response.status === 404) return { status: "down", message: "Unlimited AI access is unavailable", configured: true };
    if (response.status === 401 || response.ok && body !== null) return { status: "operational", message: "Unlimited AI access is reachable", configured: true };
    if (response.status === 403) return { status: "degraded", message: "Unlimited AI access is temporarily restricted", configured: true };
    return { status: "degraded", message: "Unlimited AI access returned an unexpected response", configured: true };
  } catch { return { status: "down", message: "Unlimited AI access is unreachable or timed out", configured: true }; }
}
export function newVietcodIdempotencyKey(externalOrderId?: string) {
  if (externalOrderId?.trim()) {
    const stableReference = createHash("sha256").update(externalOrderId.trim()).digest("hex");
    return "store-" + stableReference;
  }
  return "store-" + randomUUID();
}
