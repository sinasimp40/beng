import { eq, sql } from "drizzle-orm";
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { db, type CheckoutTransaction } from "../db";
import { settings } from "@shared/schema";

const STORAGE_KEY = "checkout_security_v1";
export type BlockTarget = "ip" | "user";
export interface SecurityBlock { id: string; target: BlockTarget; value: string; reason: string; createdAt: string; expiresAt: string; createdBy: string; since?: string }
export interface SecurityConfig { enabled: boolean; attemptLimit: number; windowMinutes: number; blockDurationMinutes: number; supportTelegram: string; manualBlocks: SecurityBlock[]; autoBlocks: SecurityBlock[]; updatedAt: string }
const defaults: SecurityConfig = { enabled: true, attemptLimit: 5, windowMinutes: 30, blockDurationMinutes: 60, supportTelegram: "", manualBlocks: [], autoBlocks: [], updatedAt: new Date(0).toISOString() };
let cachedConfig: SecurityConfig | null = null;
let cacheUntil = 0;

function isBlock(value: any): value is SecurityBlock {
  return value && typeof value.id === "string" && ["ip", "user"].includes(value.target) && typeof value.value === "string" && typeof value.expiresAt === "string";
}
function parseConfig(value?: string): SecurityConfig {
  try {
    const saved = JSON.parse(value || "{}");
    return { enabled: saved.enabled !== false, attemptLimit: Math.max(2, Math.min(100, Math.trunc(Number(saved.attemptLimit) || 5))), windowMinutes: Math.max(1, Math.min(10080, Math.trunc(Number(saved.windowMinutes) || 30))), blockDurationMinutes: Math.max(1, Math.min(525600, Math.trunc(Number(saved.blockDurationMinutes) || 60))), supportTelegram: typeof saved.supportTelegram === "string" ? saved.supportTelegram.slice(0, 80) : "", manualBlocks: Array.isArray(saved.manualBlocks) ? saved.manualBlocks.filter(isBlock).slice(-500) : [], autoBlocks: Array.isArray(saved.autoBlocks) ? saved.autoBlocks.filter(isBlock) : [], updatedAt: typeof saved.updatedAt === "string" ? saved.updatedAt : new Date(0).toISOString() };
  } catch { return { ...defaults, autoBlocks: [], manualBlocks: [] }; }
}
// Serialize changes to the JSON document. Each writer merges into the latest
// row so simultaneous blocks cannot overwrite another user's block or settings.
async function readConfig(source: typeof db | CheckoutTransaction, lock = false) {
  const query = source.select().from(settings).where(eq(settings.key, STORAGE_KEY));
  const [row] = await (lock ? query.for("update") : query);
  const config = parseConfig(row?.value);
  config.manualBlocks = config.manualBlocks.filter(isActive);
  config.autoBlocks = config.autoBlocks.filter(isActive);
  return config;
}

async function changeConfig(tx: CheckoutTransaction, change: (config: SecurityConfig) => void) {
  await tx.insert(settings).values({ key: STORAGE_KEY, value: JSON.stringify(defaults) }).onConflictDoNothing();
  const config = await readConfig(tx, true);
  change(config);
  config.updatedAt = new Date().toISOString();
  await tx.update(settings).set({ value: JSON.stringify(config) }).where(eq(settings.key, STORAGE_KEY));
  return config;
}

async function saveConfig(change: (config: SecurityConfig) => void) {
  const updated = await db.transaction(tx => changeConfig(tx, change));
  cachedConfig = null;
  return updated;
}
export function validBlockIdentity(target: BlockTarget, value: string): string | null {
  const normalized = value.trim();
  if (!normalized || normalized.length > 320) return null;
  if (target === "ip") return isIP(normalized) ? normalized : null;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return normalized.toLowerCase();
  return /^[a-f0-9-]{16,64}$/i.test(normalized) ? normalized : null;
}
function isActive(block: SecurityBlock) { return Date.parse(block.expiresAt) > Date.now(); }
export async function getSecurityConfig() {
  if (cachedConfig && cacheUntil > Date.now()) return cachedConfig;
  cachedConfig = await readConfig(db);
  cacheUntil = Date.now() + 1000;
  return cachedConfig;
}
export function normalizeSupportTelegram(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const username = trimmed.startsWith("https://t.me/") ? trimmed.slice(13) : trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!/^[A-Za-z0-9_]{5,32}$/.test(username)) return null;
  return `https://t.me/${username}`;
}
export async function updateSecurityDefaults(input: Partial<Pick<SecurityConfig, "enabled" | "attemptLimit" | "windowMinutes" | "blockDurationMinutes" | "supportTelegram">>) {
  return saveConfig(config => Object.assign(config, input));
}

export async function addManualBlock(input: { target: BlockTarget; value: string; reason?: string; durationMinutes: number; createdBy: string }) {
  const value = validBlockIdentity(input.target, input.value);
  if (!value) throw new Error(input.target === "ip" ? "Enter a valid IPv4 or IPv6 address" : "Enter a valid account email or user ID");
  const block: SecurityBlock = {
    id: randomUUID(), target: input.target, value,
    reason: input.reason?.trim().slice(0, 300) || "Manually blocked by administrator",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + input.durationMinutes * 60_000).toISOString(),
    createdBy: input.createdBy.slice(0, 254),
  };
  await saveConfig(config => {
    config.manualBlocks = config.manualBlocks.filter(row => row.target !== input.target || row.value !== value);
    if (config.manualBlocks.length >= 500) throw new Error("Maximum active manual blocks reached");
    config.manualBlocks.push(block);
  });
  return block;
}

export async function removeSecurityBlock(id: string) {
  return saveConfig(config => {
    config.manualBlocks = config.manualBlocks.filter(block => block.id !== id);
    config.autoBlocks = config.autoBlocks.filter(block => block.id !== id);
  });
}

export interface CheckoutIdentity { ip: string | null; userId?: string; email?: string; role?: string }
function matches(block: SecurityBlock, identity: CheckoutIdentity) {
  if (block.target === "ip") return block.value === identity.ip;
  return block.value.toLowerCase() === identity.userId?.toLowerCase() ||
    block.value.toLowerCase() === identity.email?.toLowerCase();
}
function activeBlock(config: SecurityConfig, identity: CheckoutIdentity) {
  return [...config.manualBlocks, ...config.autoBlocks].find(row => isActive(row) && matches(row, identity));
}

export async function findBlock(identity: CheckoutIdentity) {
  if (identity.role === "admin") return null;
  return activeBlock(await getSecurityConfig(), identity) || null;
}

// Old payment reconciliation must not release an unrelated, later block.
export async function clearAutomaticBlocksForOrder(order: {
  ipAddress: string | null; userId?: string | null; email?: string | null; createdAt: string;
}) {
  const identity = { ip: order.ipAddress, userId: order.userId || undefined, email: order.userId ? order.email || undefined : undefined };
  const applies = (block: SecurityBlock) => matches(block, identity) &&
    (!block.since || Date.parse(order.createdAt) >= Date.parse(block.since)) &&
    Date.parse(order.createdAt) <= Date.parse(block.createdAt);
  if (!(await readConfig(db)).autoBlocks.some(applies)) return;
  await saveConfig(config => { config.autoBlocks = config.autoBlocks.filter(block => !applies(block)); });
}

export function isTopupConfirming(topup: { status: string; gatewayStatus: string | null }) {
  return topup.status === "completed" ||
    ["confirming", "confirmed", "sending", "finished"].includes(topup.gatewayStatus?.toLowerCase() || "");
}

export interface Attempt { reference: string; userId: string | null; ipAddress: string | null; country: string | null; createdAt: string }
export interface BlockAlert { block: SecurityBlock; attempts: Attempt[] }

export function matchingAttempts(identity: CheckoutIdentity, attempts: Attempt[], config: SecurityConfig, now: number) {
  if (!config.enabled || identity.role === "admin") return [];
  const since = now - config.windowMinutes * 60_000;
  const recent = attempts.filter(row => Date.parse(row.createdAt) >= since && Date.parse(row.createdAt) <= now);
  const matches: { target: BlockTarget; value: string; attempts: Attempt[] }[] = [];
  // Only an authenticated account ID links attempts across networks. A guest
  // checkout email is unverified and must never count against a top-up owner.
  if (identity.userId) {
    const account = recent.filter(row => row.userId === identity.userId);
    if (account.length >= config.attemptLimit) matches.push({ target: "user", value: identity.userId, attempts: account });
  }
  if (identity.ip) {
    const network = recent.filter(row => row.ipAddress === identity.ip);
    if (network.length >= config.attemptLimit) matches.push({ target: "ip", value: identity.ip, attempts: network });
  }
  return matches;
}

async function recentAttempts(tx: CheckoutTransaction, identity: CheckoutIdentity, since: string) {
  const account = identity.userId || null;
  const ip = identity.ip;
  // Select each persisted invoice once, even when both the IP and account match.
  // The local status stays pending while the provider confirms a top-up.
  const result = await tx.execute<Attempt & Record<string, unknown>>(sql`
    SELECT reference, user_id AS "userId", ip_address AS "ipAddress", country, created_at AS "createdAt"
    FROM (
      SELECT order_id AS reference, user_id, ip_address, country, created_at
      FROM orders
      WHERE (user_id = ${account} OR ip_address = ${ip})
        AND status IN ('creating', 'pending', 'partially_paid', 'failed', 'expired')
      UNION ALL
      SELECT 'CREDIT-' || id, user_id, ip_address, country, created_at
      FROM credit_topups
      WHERE (user_id = ${account} OR ip_address = ${ip})
        AND status IN ('creating', 'pending', 'partially_paid', 'failed', 'expired')
        AND lower(coalesce(gateway_status, '')) NOT IN ('confirming', 'confirmed', 'sending', 'finished', 'refunded')
    ) attempts
    WHERE created_at::timestamptz >= ${since}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = attempts.user_id AND users.role = 'admin')
    ORDER BY created_at::timestamptz DESC
  `);
  return result.rows;
}

// Both paths lock the same identities and commit the new attempt and block
// together. Never hold a connection while waiting for the payment provider.
export async function createCheckoutAttempt<T>(
  identity: CheckoutIdentity,
  create: (tx: CheckoutTransaction) => Promise<T>,
  isReplay?: (value: T) => boolean,
): Promise<{ value: T; alerts: BlockAlert[] } | null> {
  const result = await db.transaction(async tx => {
    const alerts: BlockAlert[] = [];
    if (identity.role === "admin") return { value: await create(tx), alerts };
    const keys = [identity.ip && "checkout-ip:" + identity.ip, identity.userId && "checkout-user:" + identity.userId];
    for (const key of keys) {
      if (key) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
    }
    const config = await readConfig(tx);
    if (activeBlock(config, identity)) return null;
    const value = await create(tx);
    if (!config.enabled || isReplay?.(value)) return { value, alerts };
    const now = Date.now();
    const since = new Date(now - config.windowMinutes * 60_000).toISOString();
    const attempts = await recentAttempts(tx, identity, since);
    if (matchingAttempts(identity, attempts, config, now).length) {
      await changeConfig(tx, current => {
        if (current.windowMinutes !== config.windowMinutes || activeBlock(current, identity)) return;
        for (const match of matchingAttempts(identity, attempts, current, now)) {
          const block: SecurityBlock = {
            id: randomUUID(), target: match.target, value: match.value, since,
            reason: `${match.attempts.length} unconfirmed orders or top-ups in ${current.windowMinutes} minutes`,
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + current.blockDurationMinutes * 60_000).toISOString(),
            createdBy: "Automatic protection",
          };
          current.autoBlocks.push(block);
          alerts.push({ block, attempts: match.attempts });
        }
      });
    }
    return { value, alerts };
  });
  if (result?.alerts.length) cachedConfig = null;
  return result;
}
