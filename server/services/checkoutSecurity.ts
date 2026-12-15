import { and, desc, eq, gte, or, sql } from "drizzle-orm";
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { db, pool } from "../db";
import { orders, settings } from "@shared/schema";

const STORAGE_KEY = "checkout_security_v1";
export type BlockTarget = "ip" | "user";
export interface SecurityBlock { id: string; target: BlockTarget; value: string; reason: string; createdAt: string; expiresAt: string; createdBy: string }
export interface SecurityConfig { enabled: boolean; attemptLimit: number; windowMinutes: number; blockDurationMinutes: number; supportTelegram: string; manualBlocks: SecurityBlock[]; autoBlocks: SecurityBlock[]; updatedAt: string }
const defaults: SecurityConfig = { enabled: true, attemptLimit: 5, windowMinutes: 30, blockDurationMinutes: 60, supportTelegram: "", manualBlocks: [], autoBlocks: [], updatedAt: new Date(0).toISOString() };
let cachedConfig: SecurityConfig | null = null;
let cacheUntil = 0;
const automaticCheckAt = new Map<string, number>();

function isBlock(value: any): value is SecurityBlock {
  return value && typeof value.id === "string" && ["ip", "user"].includes(value.target) && typeof value.value === "string" && typeof value.expiresAt === "string";
}
function parseConfig(value?: string): SecurityConfig {
  try {
    const saved = JSON.parse(value || "{}");
    return { enabled: saved.enabled !== false, attemptLimit: Math.max(2, Math.min(100, Math.trunc(Number(saved.attemptLimit) || 5))), windowMinutes: Math.max(1, Math.min(10080, Math.trunc(Number(saved.windowMinutes) || 30))), blockDurationMinutes: Math.max(1, Math.min(525600, Math.trunc(Number(saved.blockDurationMinutes) || 60))), supportTelegram: typeof saved.supportTelegram === "string" ? saved.supportTelegram.slice(0, 80) : "", manualBlocks: Array.isArray(saved.manualBlocks) ? saved.manualBlocks.filter(isBlock).slice(-500) : [], autoBlocks: Array.isArray(saved.autoBlocks) ? saved.autoBlocks.filter(isBlock).slice(-500) : [], updatedAt: typeof saved.updatedAt === "string" ? saved.updatedAt : new Date(0).toISOString() };
  } catch { return { ...defaults }; }
}
async function loadRecord() {
  let [row] = await db.select().from(settings).where(eq(settings.key, STORAGE_KEY));
  if (!row) {
    await db.insert(settings).values({ key: STORAGE_KEY, value: JSON.stringify(defaults) }).onConflictDoNothing();
    [row] = await db.select().from(settings).where(eq(settings.key, STORAGE_KEY));
  }
  return { value: row?.value || JSON.stringify(defaults), config: parseConfig(row?.value) };
}
async function saveConfig(next: SecurityConfig) {
  for (let i = 0; i < 8; i++) {
    const current = await loadRecord();
    const updated = { ...next, updatedAt: new Date().toISOString() };
    const result = await db.update(settings).set({ value: JSON.stringify(updated) }).where(and(eq(settings.key, STORAGE_KEY), eq(settings.value, current.value))).returning({ key: settings.key });
    if (result.length) { cachedConfig = updated; cacheUntil = Date.now() + 1000; return updated; }
  }
  throw new Error("Security settings changed concurrently. Retry the change.");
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
  const { config } = await loadRecord();
  const manualBlocks = config.manualBlocks.filter(isActive);
  const autoBlocks = config.autoBlocks.filter(isActive);
  if (manualBlocks.length !== config.manualBlocks.length || autoBlocks.length !== config.autoBlocks.length) await saveConfig({ ...config, manualBlocks, autoBlocks });
  cachedConfig = { ...config, manualBlocks, autoBlocks };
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
  const config = await getSecurityConfig();
  return saveConfig({ ...config, enabled: input.enabled ?? config.enabled, attemptLimit: input.attemptLimit ?? config.attemptLimit, windowMinutes: input.windowMinutes ?? config.windowMinutes, blockDurationMinutes: input.blockDurationMinutes ?? config.blockDurationMinutes, supportTelegram: input.supportTelegram ?? config.supportTelegram });
}
export async function addManualBlock(input: { target: BlockTarget; value: string; reason?: string; durationMinutes: number; createdBy: string }) {
  const identity = validBlockIdentity(input.target, input.value);
  if (!identity) throw new Error(input.target === "ip" ? "Enter a valid IPv4 or IPv6 address" : "Enter a valid account email or user ID");
  const config = await getSecurityConfig();
  const replacing = config.manualBlocks.some(row => row.target === input.target && row.value === identity);
  if (!replacing && config.manualBlocks.length >= 500) throw new Error("Maximum active manual blocks reached");
  const duration = Math.max(1, Math.min(525600, Math.trunc(input.durationMinutes)));
  const block: SecurityBlock = { id: randomUUID(), target: input.target, value: identity, reason: (input.reason || "Manually blocked by administrator").trim().slice(0, 300), createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + duration * 60_000).toISOString(), createdBy: input.createdBy.slice(0, 254) };
  return saveConfig({ ...config, manualBlocks: [...config.manualBlocks.filter(row => !(row.target === block.target && row.value === block.value)), block] });
}
export async function removeManualBlock(id: string) {
  const config = await getSecurityConfig();
  return saveConfig({ ...config, manualBlocks: config.manualBlocks.filter(block => block.id !== id) });
}
export async function removeSecurityBlock(id: string) {
  const config = await getSecurityConfig();
  return saveConfig({ ...config, manualBlocks: config.manualBlocks.filter(block => block.id !== id), autoBlocks: config.autoBlocks.filter(block => block.id !== id) });
}
export async function clearAutomaticBlocksForOrder(order: { ipAddress: string | null; userId?: string | null; email?: string | null }) {
  const config = await getSecurityConfig();
  const autoBlocks = config.autoBlocks.filter(block => !(block.target === "ip" && order.ipAddress && block.value === order.ipAddress || block.target === "user" && (order.email && block.value === order.email.toLowerCase() || order.userId && block.value === order.userId)));
  if (autoBlocks.length !== config.autoBlocks.length) await saveConfig({ ...config, autoBlocks });
}
export async function findBlock(identity: { ip: string | null; userId?: string; email?: string; role?: string }) {
  if (identity.role === "admin") return null;
  const config = await getSecurityConfig();
  return [...config.manualBlocks, ...config.autoBlocks].find(block => isActive(block) && (block.target === "ip" && !!identity.ip && block.value === identity.ip || block.target === "user" && !!identity.userId && block.value.toLowerCase() === identity.userId.toLowerCase() || block.target === "user" && !!identity.email && block.value.toLowerCase() === identity.email.toLowerCase())) || null;
}
export async function countRecentAttempts(identity: { ip: string | null; userId?: string; email?: string }, since: Date, olderThan = new Date()) {
  const statusFilter = sql`lower(${orders.status}) IN ('creating', 'pending', 'partially_paid', 'failed', 'expired')`;
  const count = async (target: BlockTarget, value?: string) => {
    if (!value) return 0;
    const clause = target === "ip"
      ? eq(orders.ipAddress, value)
      : or(identity.userId ? eq(orders.userId, identity.userId) : undefined, identity.email ? sql`lower(${orders.email}) = ${identity.email.toLowerCase()}` : undefined)!;
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(orders)
      .where(and(sql`${orders.createdAt}::timestamptz >= ${since.toISOString()}::timestamptz`, sql`${orders.createdAt}::timestamptz <= ${olderThan.toISOString()}::timestamptz`, statusFilter, clause));
    return Number(row?.count || 0);
  };
  const userCount = await count("user", identity.userId || identity.email);
  return { ipCount: await count("ip", identity.ip || undefined), userCount };
}
export async function getRecentUnconfirmedOrders(identity: { ip: string | null; userId?: string; email?: string }, since: Date, olderThan: Date, limit = 100) {
  const statusFilter = sql`lower(${orders.status}) IN ('creating', 'pending', 'partially_paid', 'failed', 'expired')`;
  const identityFilter = or(
    identity.ip ? eq(orders.ipAddress, identity.ip) : undefined,
    identity.userId ? eq(orders.userId, identity.userId) : undefined,
    identity.email ? sql`lower(${orders.email}) = ${identity.email.toLowerCase()}` : undefined,
  );
  if (!identityFilter) return [];
  return db.select({ orderId: orders.orderId, email: orders.email, country: orders.country, ipAddress: orders.ipAddress, createdAt: orders.createdAt })
    .from(orders)
    .where(and(sql`${orders.createdAt}::timestamptz >= ${since.toISOString()}::timestamptz`, sql`${orders.createdAt}::timestamptz <= ${olderThan.toISOString()}::timestamptz`, statusFilter, identityFilter))
    .orderBy(desc(orders.createdAt)).limit(Math.max(1, Math.min(100, limit)));
}
export async function acquireCheckoutAttemptLock(identity: { ip: string | null; userId?: string }) {
  const keys = [identity.ip && "checkout-ip:" + identity.ip, identity.userId && "checkout-user:" + identity.userId].filter((value): value is string => Boolean(value)).sort();
  if (!keys.length) return () => {};
  const client = await pool.connect();
  const held: string[] = [];
  try {
    for (const key of keys) { await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]); held.push(key); }
  } catch (error) {
    for (const key of held.reverse()) { try { await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]); } catch {} }
    client.release();
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    void (async () => {
      for (const key of held.reverse()) { try { await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]); } catch {} }
      client.release();
    })();
  };
}
export async function applyAutomaticAttemptProtection(identity: { ip: string | null; userId?: string; email?: string; role?: string }, forceCheck = false) {
  if (identity.role === "admin") return null;
  const identityKey = identity.userId ? `user:${identity.userId}` : identity.email ? `email:${identity.email.toLowerCase()}` : identity.ip ? `ip:${identity.ip}` : null;
  if (!identityKey) return null;
  const now = Date.now();
  if (!forceCheck && (automaticCheckAt.get(identityKey) || 0) > now - 10_000) return null;
  automaticCheckAt.set(identityKey, now);
  if (automaticCheckAt.size > 5000) {
    for (const [key, checkedAt] of automaticCheckAt) if (checkedAt <= now - 60_000) automaticCheckAt.delete(key);
  }
  const config = await getSecurityConfig();
  if (!config.enabled) return null;
  const counts = await countRecentAttempts(identity, new Date(now - config.windowMinutes * 60_000), new Date(now));
  const target: BlockTarget | null = (identity.userId || identity.email) && counts.userCount >= config.attemptLimit
    ? "user" : identity.ip && counts.ipCount >= config.attemptLimit ? "ip" : null;
  return createAutomaticAttemptBlock(identity, target, counts, config);
}
export async function createAutomaticAttemptBlock(
  identity: { ip: string | null; userId?: string; email?: string; role?: string },
  target: BlockTarget | null,
  counts: { ipCount: number; userCount: number },
  config: SecurityConfig,
) {
  if (identity.role === "admin" || !config.enabled || !target) return null;
  const value = target === "user" ? (identity.email || identity.userId || "").toLowerCase() : identity.ip || "";
  if (!value) return null;
  const exists = [...config.manualBlocks, ...config.autoBlocks].some(block => block.target === target && block.value === value && isActive(block));
  if (exists) return null;
  const count = target === "user" ? counts.userCount : counts.ipCount;
  const block: SecurityBlock = { id: randomUUID(), target, value, reason: "Automatic block after " + count + " unconfirmed orders in " + config.windowMinutes + " minutes", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + config.blockDurationMinutes * 60_000).toISOString(), createdBy: "Automatic protection" };
  await saveConfig({ ...config, autoBlocks: [...config.autoBlocks.filter(row => !(row.target === target && row.value === value)), block].slice(-500) });
  return block;
}
export async function createAutomaticBlock(identity: { ip: string | null; userId?: string; email?: string; role?: string }, target: BlockTarget, suppliedConfig?: SecurityConfig) {
  if (identity.role === "admin") return null;
  const value = target === "user" ? identity.userId : identity.ip;
  if (!value) return null;
  const config = suppliedConfig || await getSecurityConfig();
  const existing = (await getSecurityConfig()).autoBlocks.find(block => isActive(block) && block.target === target && block.value === value);
  if (existing) return existing;
  const block: SecurityBlock = { id: randomUUID(), target, value, reason: "Automatic block after " + config.attemptLimit + " unconfirmed order attempts", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + config.blockDurationMinutes * 60_000).toISOString(), createdBy: "Automatic protection" };
  return saveConfig({ ...config, autoBlocks: [...config.autoBlocks.filter(row => !(row.target === target && row.value === value)), block].slice(-500) });
}
export async function removeAutoBlock(id: string) {
  const config = await getSecurityConfig();
  return saveConfig({ ...config, autoBlocks: config.autoBlocks.filter(block => block.id !== id) });
}
