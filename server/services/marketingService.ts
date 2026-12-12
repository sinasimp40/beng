import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import postcss from "postcss";
import { db } from "../db";
import { emailService } from "../email";
import { storage } from "../storage";
import { marketingCampaigns, marketingRecipients, marketingUnsubscribes, orders, products, users } from "@shared/schema";
import type { MarketingCampaign, MarketingRecipient, Product } from "@shared/schema";

export const MARKETING_STATUSES = ["creating", "pending", "confirming", "fulfilling", "completed", "failed", "fulfillment_failed", "refunded"] as const;
export const MARKETING_CAMPAIGN_STATUSES = ["draft", "prepared", "sending", "paused", "completed", "cancelled", "failed"] as const;

type MarketingStatus = (typeof MARKETING_STATUSES)[number];
const LEASE_TIMEOUT_MS = 10 * 60 * 1000;

export type MarketingInput = {
  name: string;
  subject: string;
  htmlContent: string;
  productIds: string[];
  targetStatuses: MarketingStatus[];
  sendDelaySeconds: number;
  dailyLimit: number;
  consentAcknowledged: boolean;
};

export function parseStringArray(raw: string, allowed?: readonly string[]): string[] {
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    return values.filter((value): value is string => typeof value === "string" && (!allowed || allowed.includes(value)));
  } catch (error) {
    return [];
  }
}

export function removeMarketingUnsubscribeLinks(html: string): string {
  return html.replace(/<a\b[^>]*>([\s\S]*?)<\/a\s*>/gi, (anchor, contents: string) => {
    const href = anchor.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const destination = href?.[1] ?? href?.[2] ?? href?.[3] ?? "";
    const label = contents.replace(/<[^>]*>/g, "");
    return /unsubscribe/i.test(destination) || /unsubscribe/i.test(label) || /\{\{\s*unsubscribeUrl\s*\}\}/i.test(destination) ? "" : anchor;
  });
}

function normalizeEmail(value: unknown): string | null {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>'"]/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character]!));
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#(?:x([\da-f]{1,8})|(\d{1,10}));?/gi, (_entity, hex: string | undefined, decimal: string | undefined) => {
      const point = Number.parseInt(hex || decimal || "0", hex ? 16 : 10);
      return point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
    })
    .replace(/&colon;?/gi, ":").replace(/&tab;?/gi, "\t").replace(/&newline;?/gi, "\n")
    .replace(/&quot;?/gi, '"').replace(/&apos;?/gi, "'").replace(/&amp;?/gi, "&").replace(/&lt;?/gi, "<").replace(/&gt;?/gi, ">");
}

function sanitizeMarketingCss(css: string): string {
  try {
    const root = postcss.parse(css, { from: undefined });
    root.walkAtRules(rule => {
      const normalizedName = rule.name.replace(/\\([\da-f]{1,6})\s?|\\(.)/gi, (_escape, hex: string | undefined, character: string | undefined) => hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : character || "").toLowerCase();
      if (["import", "charset", "namespace"].includes(normalizedName)) rule.remove();
    });
    root.walkDecls(declaration => {
      const normalized = declaration.value
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\\([\da-f]{1,6})\s?|\\(.)/gi, (_escape, hex: string | undefined, character: string | undefined) => hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : character || "")
        .replace(/[\u0000-\u0020\u007f]+/g, "")
        .toLowerCase();
      const property = declaration.prop.replace(/\\([\da-f]{1,6})\s?|\\(.)/gi, (_escape, hex: string | undefined, character: string | undefined) => hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : character || "").toLowerCase();
      if (["behavior", "-moz-binding"].includes(property) || /expression\(|javascript:|vbscript:|file:|data:/.test(normalized)) declaration.remove();
    });
    return root.toString();
  } catch {
    return "";
  }
}

// Marketing HTML is rendered in an admin preview and sent to third-party mail
// clients. Keep custom templates useful (tables, inline CSS, style blocks) but
// never allow executable markup, event handlers, or javascript URLs through.
export function sanitizeMarketingHtml(html: string): string {
  return html
    .replace(/<\s*(script|iframe|object|embed|form|input|textarea|select|button|meta|link)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*(script|iframe|object|embed|form|input|textarea|select|button|meta|link)\b[^>]*\/?>/gi, "")
    .replace(/([\s/])on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "$1")
    .replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (_match, attributes: string, css: string) => `<style${attributes}>${sanitizeMarketingCss(css)}</style>`)
    .replace(/(\s)style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (_match, space: string, doubleQuoted?: string, singleQuoted?: string, unquoted?: string) => {
      const safeCss = sanitizeMarketingCss(decodeHtmlEntities(doubleQuoted ?? singleQuoted ?? unquoted ?? ""));
      return `${space}style="${safeCss.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"`;
    })
    .replace(/\b(href|src|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (attribute, name: string, doubleQuoted?: string, singleQuoted?: string, unquoted?: string) => {
      const value = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
      const decoded = decodeHtmlEntities(value);
      const normalized = decoded.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
      return /^(?:javascript|vbscript|data|file):/.test(normalized) ? `${name}="#"` : attribute;
    });
}

export async function marketingOrigin(): Promise<string | null> {
  const configured = process.env.PUBLIC_APP_ORIGIN?.trim().replace(/\/$/, "");
  const candidates = [configured, await storage.getSetting("marketing_public_origin")];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" && parsed.hostname) return parsed.origin;
    } catch (error) {
      // Try the next configured origin.
    }
  }
  return null;
}

async function unsubscribeSecret(): Promise<string> {
  const existing = await storage.getSetting("marketing_unsubscribe_secret");
  if (existing && existing.length >= 32) return existing;
  const generated = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await storage.setSetting("marketing_unsubscribe_secret", generated);
  return generated;
}

export async function unsubscribeToken(email: string): Promise<string> {
  const encoded = Buffer.from(email, "utf8").toString("base64url");
  const signature = createHmac("sha256", await unsubscribeSecret()).update(email).digest("base64url");
  return `${encoded}.${signature}`;
}

export async function emailFromUnsubscribeToken(token: string): Promise<string | null> {
  const [encoded, received] = token.split(".");
  if (!encoded || !received) return null;
  let email: string | null = null;
  try { email = normalizeEmail(Buffer.from(encoded, "base64url").toString("utf8")); } catch { return null; }
  if (!email) return null;
  const expected = createHmac("sha256", await unsubscribeSecret()).update(email).digest("base64url");
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  if (receivedBytes.length !== expectedBytes.length || !timingSafeEqual(receivedBytes, expectedBytes)) return null;
  return email;
}
export async function selectedMarketingProducts(campaign: MarketingCampaign): Promise<Product[]> {
  const ids = parseStringArray(campaign.productIds);
  if (!ids.length) return [];
  return db.select().from(products).where(inArray(products.id, ids));
}

export function resolveMarketingImageUrl(imageUrl: string | null | undefined, siteOrigin: string): string | null {
  const raw = String(imageUrl || '').trim();
  if (!raw) return null;
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(raw)) return raw;
  try {
    // Site uploads are stored as /uploads/... and must be made absolute for
    // email clients. A relative URL was the reason previews/sent mail lost images.
    const resolved = new URL(raw, new URL(siteOrigin).origin + '/');
    if (!['http:', 'https:'].includes(resolved.protocol) || resolved.username || resolved.password) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

export function renderMarketingProductCards(items: Product[], siteOrigin: string): string {
  const cards = items.map(product => {
    const name = escapeHtml(product.name);
    const imageUrl = resolveMarketingImageUrl(product.imageUrl, siteOrigin);
    const initial = escapeHtml((String(product.name || '').trim()[0] || 'B').toUpperCase());
    const image = imageUrl
      ? '<img src="' + escapeHtml(imageUrl) + '" alt="' + name + '" width="112" height="112" style="display:block;width:112px;height:112px;object-fit:cover;border-radius:14px;border:1px solid #dbe5e3;background:#f8fafc" />'
      : '<table role="presentation" width="112" height="112" cellspacing="0" cellpadding="0" style="width:112px;height:112px;border-radius:14px;background:#0f766e"><tr><td align="center" style="color:#ffffff;font-size:38px;font-weight:700;font-family:Arial,sans-serif">' + initial + '</td></tr></table>';
    const description = escapeHtml(String(product.description || '').replace(/\s+/g, ' ').trim().slice(0, 320));
    return '<table class="bb-product-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 16px;border:1px solid #dbe5e3;border-radius:16px;border-collapse:separate;background:#ffffff">' +
      '<tr><td class="bb-product-image-cell" style="padding:18px;vertical-align:top;width:112px">' + image + '</td>' +
      '<td class="bb-product-detail-cell" style="padding:18px 18px 18px 0;vertical-align:top;font-family:Arial,sans-serif">' +
      '<div style="font-size:18px;line-height:24px;font-weight:700;color:#111827;overflow-wrap:anywhere;word-break:break-word">' + name + '</div>' +
      (description ? '<div style="margin-top:7px;font-size:14px;line-height:22px;color:#5b6572">' + description + '</div>' : '') +
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:16px"><tr>' +
      '<td style="vertical-align:middle"><span style="font-size:20px;line-height:26px;font-weight:700;color:#0f766e">$' + Number(product.price).toFixed(2) + '</span></td>' +
      '<td align="right" style="vertical-align:middle"><a href="' + escapeHtml(siteOrigin) + '" style="display:inline-block;padding:10px 15px;border-radius:10px;background:#0f766e;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700">View in store</a></td>' +
      '</tr></table></td></tr></table>';
  }).join('');
  return cards ? '<style>@media only screen and (max-width:480px){.bb-product-image-cell{display:block!important;width:auto!important;padding:18px 18px 0!important}.bb-product-detail-cell{display:block!important;width:auto!important;padding:16px 18px 18px!important}}</style>' + cards : '';
}

export async function renderMarketingEmail(campaign: MarketingCampaign, recipientEmail: string): Promise<{ subject: string; html: string }> {
  const siteOrigin = await marketingOrigin();
  if (!siteOrigin) throw new Error("Set PUBLIC_APP_ORIGIN to your HTTPS public site URL before sending marketing email");
  const isProductCampaign = parseStringArray(campaign.productIds).length > 0;
  const [shopName, items, token] = await Promise.all([
    storage.getSetting("shop_name"),
    selectedMarketingProducts(campaign),
    isProductCampaign ? Promise.resolve(null) : unsubscribeToken(recipientEmail),
  ]);
  const first = items[0];
  const values: Record<string, string> = {
    shopName: escapeHtml(shopName || "BuyBit"),
    customerEmail: escapeHtml(recipientEmail),
    productCards: renderMarketingProductCards(items, siteOrigin),
    productName: escapeHtml(first?.name || ""),
    productPrice: first ? `$${Number(first.price).toFixed(2)}` : "",
    productDescription: escapeHtml(first?.description || ""),
    productImage: escapeHtml(resolveMarketingImageUrl(first?.imageUrl, siteOrigin) || ""),
    productUrl: siteOrigin,
    themeColor: "#0f766e",
    themeRgba: "rgba(15,118,110,.12)",
  };
  if (token) values.unsubscribeUrl = `${siteOrigin}/api/marketing/unsubscribe?token=${encodeURIComponent(token)}`;
  let html = sanitizeMarketingHtml(campaign.htmlContent);
  if (isProductCampaign) html = removeMarketingUnsubscribeLinks(html);
  let subject = campaign.subject;
  for (const [key, value] of Object.entries(values)) {
    html = html.replace(new RegExp(`{{${key}}}`, "g"), value);
    subject = subject.replace(new RegExp(`{{${key}}}`, "g"), value);
  }
  return { subject, html };
}
export class MarketingActionError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type MarketingTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type AudienceUser = { email: string; banned: number; role: string };
// Rebuilding an audience is deliberately limited to campaigns that could later be
// started. Managing an existing recipient log is broader: a cancelled/failed
// campaign must be cleanable without making it sendable again.
export const EDITABLE_MARKETING_STATUSES = ["draft", "prepared", "paused"] as const;
export const MANAGEABLE_MARKETING_RECIPIENT_STATUSES = ["draft", "prepared", "paused", "cancelled", "failed"] as const;
export const REMOVABLE_MARKETING_RECIPIENT_STATUSES = ["pending", "failed", "cancelled"] as const;

export function marketingRecipientCanBeRemoved(status: string): boolean {
  return (REMOVABLE_MARKETING_RECIPIENT_STATUSES as readonly string[]).includes(status);
}

export function marketingEmailBlockReason(email: string, accounts: AudienceUser[], unsubscribes: { email: string }[], adminEmail?: string | null): string | null {
  const normalized = normalizeEmail(email);
  if (!normalized) return "Enter a valid email address";
  const matches = accounts.filter(account => normalizeEmail(account.email) === normalized);
  if (normalizeEmail(adminEmail) === normalized || matches.some(account => account.role === "admin")) return "Admin accounts are excluded from campaigns. Use Send test to me instead.";
  if (matches.some(account => account.banned === 1)) return "This account is banned and cannot receive marketing email";
  if (unsubscribes.some(row => normalizeEmail(row.email) === normalized)) return "This email has unsubscribed from product updates";
  return null;
}

async function lockedMarketingCampaign(tx: MarketingTransaction, id: string): Promise<MarketingCampaign> {
  const [campaign] = await tx.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, id)).for("update");
  if (!campaign) throw new MarketingActionError("Campaign not found", 404);
  return campaign;
}

async function assertNoMarketingDeliveryInFlight(tx: MarketingTransaction, campaign: MarketingCampaign): Promise<void> {
  const [inFlight] = await tx.select({ id: marketingRecipients.id }).from(marketingRecipients)
    .where(and(eq(marketingRecipients.campaignId, campaign.id), eq(marketingRecipients.status, "sending"))).limit(1);
  if (inFlight) throw new MarketingActionError("An email is still being delivered. Wait for it to finish before changing recipients.", 409);
}

async function assertAudienceEditable(tx: MarketingTransaction, campaign: MarketingCampaign): Promise<void> {
  if (!(EDITABLE_MARKETING_STATUSES as readonly string[]).includes(campaign.status)) throw new MarketingActionError("Recipients can be rebuilt only on draft, prepared, or paused campaigns. Pause sending first.", 409);
  await assertNoMarketingDeliveryInFlight(tx, campaign);
}

async function assertRecipientsManageable(tx: MarketingTransaction, campaign: MarketingCampaign): Promise<void> {
  if (!(MANAGEABLE_MARKETING_RECIPIENT_STATUSES as readonly string[]).includes(campaign.status)) {
    throw new MarketingActionError("Recipients can be changed on draft, prepared, paused, cancelled, or failed campaigns. Pause sending first.", 409);
  }
  await assertNoMarketingDeliveryInFlight(tx, campaign);
}

async function recipientBlockReason(database: Pick<MarketingTransaction, "select">, email: string, adminEmail?: string | null): Promise<string | null> {
  const normalized = normalizeEmail(email);
  if (!normalized) return "Enter a valid email address";
  const [accounts, unsubscribes] = await Promise.all([
    database.select({ email: users.email, role: users.role, banned: users.banned }).from(users).where(sql`lower(trim(${users.email})) = ${normalized}`),
    database.select({ email: marketingUnsubscribes.email }).from(marketingUnsubscribes).where(sql`lower(trim(${marketingUnsubscribes.email})) = ${normalized}`),
  ]);
  return marketingEmailBlockReason(normalized, accounts, unsubscribes, adminEmail);
}
async function refreshMarketingCounts(tx: MarketingTransaction, campaignId: string): Promise<MarketingCampaign> {
  const [counts] = await tx.select({
    total: sql<number>`count(*) filter (where ${marketingRecipients.status} <> 'removed')::int`,
    sent: sql<number>`count(*) filter (where ${marketingRecipients.status} = 'sent')::int`,
    failed: sql<number>`count(*) filter (where ${marketingRecipients.status} = 'failed')::int`,
  }).from(marketingRecipients).where(eq(marketingRecipients.campaignId, campaignId));
  const [campaign] = await tx.update(marketingCampaigns).set({
    recipientCount: Number(counts.total), sentCount: Number(counts.sent), failedCount: Number(counts.failed), updatedAt: new Date().toISOString(),
  }).where(eq(marketingCampaigns.id, campaignId)).returning();
  return campaign;
}

export async function prepareMarketingRecipients(input: Pick<MarketingCampaign, "id">): Promise<number> {
  return db.transaction(async tx => {
    const campaign = await lockedMarketingCampaign(tx, input.id);
    await assertAudienceEditable(tx, campaign);
    const statuses = parseStringArray(campaign.targetStatuses, MARKETING_STATUSES);
    if (!statuses.length) throw new MarketingActionError("Choose at least one order status");
    const [matchingOrders, accounts, unsubscribes, queued] = await Promise.all([
      tx.select({ email: orders.email, status: orders.status }).from(orders).where(inArray(orders.status, statuses)),
      tx.select({ email: users.email, banned: users.banned, role: users.role }).from(users),
      tx.select({ email: marketingUnsubscribes.email }).from(marketingUnsubscribes),
      tx.select().from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, campaign.id), eq(marketingRecipients.status, "pending"))),
    ]);
    // This also cleans lists prepared before admin exclusion was introduced.
    for (const row of queued) {
      const reason = marketingEmailBlockReason(row.email, accounts, unsubscribes, campaign.createdByEmail);
      if (reason) await tx.update(marketingRecipients).set({ status: "removed", lastError: reason }).where(eq(marketingRecipients.id, row.id));
    }
    const recipients = new Map<string, Set<string>>();
    for (const order of matchingOrders) {
      const email = normalizeEmail(order.email);
      if (!email || marketingEmailBlockReason(email, accounts, unsubscribes, campaign.createdByEmail)) continue;
      const matched = recipients.get(email) || new Set<string>();
      matched.add(order.status);
      recipients.set(email, matched);
    }
    const existing = await tx.select({ email: marketingRecipients.email }).from(marketingRecipients).where(eq(marketingRecipients.campaignId, campaign.id));
    const knownEmails = new Set(existing.map(row => normalizeEmail(row.email)));
    const additions = [...recipients].filter(([email]) => !knownEmails.has(email)).map(([email, matched]) => ({
      campaignId: campaign.id, email, matchedStatuses: JSON.stringify([...matched]), status: "pending", nextAttemptAt: new Date().toISOString(),
    }));
    // Removed rows remain as campaign-only exclusions, so preparing again cannot
    // silently put a removed or edited-away address back into the sending list.
    for (let offset = 0; offset < additions.length; offset += 500) {
      await tx.insert(marketingRecipients).values(additions.slice(offset, offset + 500)).onConflictDoNothing();
    }
    await tx.update(marketingCampaigns).set({ status: campaign.status === "paused" ? "paused" : "prepared", lastError: null }).where(eq(marketingCampaigns.id, campaign.id));
    return (await refreshMarketingCounts(tx, campaign.id)).recipientCount;
  });
}

export async function saveMarketingRecipient(campaignId: string, rawEmail: string, recipientId?: string): Promise<MarketingRecipient> {
  const email = normalizeEmail(rawEmail);
  if (!email) throw new MarketingActionError("Enter a valid email address");
  return db.transaction(async tx => {
    const campaign = await lockedMarketingCampaign(tx, campaignId);
    await assertRecipientsManageable(tx, campaign);
    const reason = await recipientBlockReason(tx, email, campaign.createdByEmail);
    if (reason) throw new MarketingActionError(reason);
    let previous: MarketingRecipient | undefined;
    if (recipientId) {
      [previous] = await tx.select().from(marketingRecipients).where(and(eq(marketingRecipients.id, recipientId), eq(marketingRecipients.campaignId, campaignId)));
      if (!previous) throw new MarketingActionError("Recipient not found", 404);
      if (previous.status !== "pending" || previous.attempts !== 0) throw new MarketingActionError("Only recipients with no delivery attempts can be edited", 409);
      if (normalizeEmail(previous.email) === email) return previous;
    }
    const [duplicate] = await tx.select().from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, campaignId), sql`lower(trim(${marketingRecipients.email})) = ${email}`));
    if (duplicate && (duplicate.status !== "removed" || duplicate.attempts !== 0)) throw new MarketingActionError("This email is already in the campaign", 409);
    const values = { email, status: "pending", source: "manual", matchedStatuses: previous?.matchedStatuses || "[]", nextAttemptAt: new Date().toISOString(), lastError: null };
    let recipient: MarketingRecipient;
    if (duplicate) {
      [recipient] = await tx.update(marketingRecipients).set(values).where(eq(marketingRecipients.id, duplicate.id)).returning();
    } else {
      [recipient] = await tx.insert(marketingRecipients).values({ campaignId, ...values }).returning();
    }
    if (previous) await tx.update(marketingRecipients).set({ status: "removed", lastError: "Email edited before delivery" }).where(eq(marketingRecipients.id, previous.id));
    await refreshMarketingCounts(tx, campaignId);
    return recipient;
  });
}

export async function removeMarketingRecipient(campaignId: string, recipientId: string): Promise<void> {
  await db.transaction(async tx => {
    const campaign = await lockedMarketingCampaign(tx, campaignId);
    await assertRecipientsManageable(tx, campaign);
    const [recipient] = await tx.select().from(marketingRecipients).where(and(eq(marketingRecipients.id, recipientId), eq(marketingRecipients.campaignId, campaignId)));
    if (!recipient) throw new MarketingActionError("Recipient not found", 404);
    if (!marketingRecipientCanBeRemoved(recipient.status)) throw new MarketingActionError("Sent recipients are kept as delivery history. Pending, failed, or cancelled recipients can be removed.", 409);
    await tx.update(marketingRecipients).set({ status: "removed", lastError: "Removed from this campaign by an admin" }).where(eq(marketingRecipients.id, recipientId));
    await refreshMarketingCounts(tx, campaignId);
  });
}

export async function deleteMarketingCampaign(id: string): Promise<void> {
  await db.transaction(async tx => {
    const campaign = await lockedMarketingCampaign(tx, id);
    if (campaign.status === "sending") throw new MarketingActionError("Pause or cancel sending before deleting this campaign", 409);
    const [inFlight] = await tx.select({ id: marketingRecipients.id }).from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, id), eq(marketingRecipients.status, "sending"))).limit(1);
    if (inFlight) throw new MarketingActionError("An email is still being delivered. Wait for it to finish before deleting this campaign.", 409);
    // The FK deletes only this campaign's recipient log. Customer and order data stay intact.
    await tx.delete(marketingCampaigns).where(eq(marketingCampaigns.id, id));
  });
}

export async function transitionMarketingCampaign(id: string, action: "start" | "resume" | "pause" | "cancel"): Promise<MarketingCampaign> {
  return db.transaction(async tx => {
    const campaign = await lockedMarketingCampaign(tx, id);
    if (action === "start" || action === "resume") {
      if (campaign.status !== (action === "start" ? "prepared" : "paused")) throw new MarketingActionError(action === "start" ? "Prepare the recipient list before starting" : "Only paused campaigns can resume", 409);
      if (campaign.consentAcknowledged !== 1) throw new MarketingActionError("Confirm recipient permission before sending");
      const [pending] = await tx.select({ id: marketingRecipients.id }).from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, id), eq(marketingRecipients.status, "pending"))).limit(1);
      if (!pending) throw new MarketingActionError("There are no pending recipients to send");
    } else if (action === "pause" && !["prepared", "sending"].includes(campaign.status)) {
      throw new MarketingActionError("Campaign is not currently pausable", 409);
    } else if (action === "cancel" && !["draft", "prepared", "paused", "sending"].includes(campaign.status)) {
      throw new MarketingActionError("Campaign is already finished", 409);
    }
    const now = new Date().toISOString();
    const [updated] = await tx.update(marketingCampaigns).set({
      status: action === "pause" ? "paused" : action === "cancel" ? "cancelled" : "sending", updatedAt: now,
      ...(action === "start" ? { startedAt: now } : {}),
      ...(action === "start" || action === "resume" ? { lastError: null } : {}),
    }).where(eq(marketingCampaigns.id, id)).returning();
    return updated;
  });
}

function manilaDayStart(): string {
  const offset = 8 * 60 * 60 * 1000;
  const manila = new Date(Date.now() + offset);
  return new Date(Date.UTC(manila.getUTCFullYear(), manila.getUTCMonth(), manila.getUTCDate()) - offset).toISOString();
}

// Claiming and admin edits share a campaign-row lock. A paused campaign cannot
// acquire a new delivery lease while its recipient list is being changed.
export async function claimMarketingDelivery(campaignId: string): Promise<{ campaign: MarketingCampaign; recipient: MarketingRecipient; leaseId: string } | null> {
  return db.transaction(async tx => {
    const campaign = await lockedMarketingCampaign(tx, campaignId);
    if (campaign.status !== "sending") return null;
    const now = new Date();
    const nowIso = now.toISOString();
    const stale = await tx.update(marketingRecipients).set({
      status: "failed", leaseId: null, claimedAt: null,
      lastError: "Delivery outcome is uncertain after a worker interruption; it was not retried automatically.",
    }).where(and(eq(marketingRecipients.campaignId, campaign.id), eq(marketingRecipients.status, "sending"), lte(marketingRecipients.claimedAt, new Date(now.getTime() - LEASE_TIMEOUT_MS).toISOString()))).returning({ id: marketingRecipients.id });
    if (stale.length) await refreshMarketingCounts(tx, campaign.id);
    const [recipient] = await tx.select().from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, campaign.id), eq(marketingRecipients.status, "pending"), lte(marketingRecipients.nextAttemptAt, nowIso))).orderBy(asc(marketingRecipients.createdAt), asc(marketingRecipients.id)).limit(1).for("update");
    if (!recipient) {
      const [remaining] = await tx.select({ id: marketingRecipients.id }).from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, campaign.id), inArray(marketingRecipients.status, ["pending", "sending"]))).limit(1);
      if (!remaining) await tx.update(marketingCampaigns).set({ status: "completed", completedAt: nowIso, updatedAt: nowIso }).where(eq(marketingCampaigns.id, campaign.id));
      return null;
    }
    if (campaign.nextSendAt && campaign.nextSendAt > nowIso) return null;
    const [{ count: sentToday }] = await tx.select({ count: sql<number>`count(*)::int` }).from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, campaign.id), eq(marketingRecipients.status, "sent"), gte(marketingRecipients.sentAt, manilaDayStart())));
    if (Number(sentToday) >= campaign.dailyLimit) return null;
    const [inFlight] = await tx.select({ id: marketingRecipients.id }).from(marketingRecipients).where(and(eq(marketingRecipients.campaignId, campaign.id), eq(marketingRecipients.status, "sending"))).limit(1);
    if (inFlight) return null;
    const leaseId = randomUUID();
    await tx.update(marketingCampaigns).set({ nextSendAt: new Date(now.getTime() + campaign.sendDelaySeconds * 1000).toISOString(), updatedAt: nowIso }).where(eq(marketingCampaigns.id, campaign.id));
    const [claimed] = await tx.update(marketingRecipients).set({ status: "sending", leaseId, claimedAt: nowIso, attempts: sql`${marketingRecipients.attempts} + 1`, lastError: null }).where(eq(marketingRecipients.id, recipient.id)).returning();
    return { campaign, recipient: claimed, leaseId };
  });
}

async function finishMarketingDelivery(campaignId: string, recipientId: string, leaseId: string, status: "sent" | "failed" | "cancelled", error?: string): Promise<void> {
  await db.transaction(async tx => {
    await lockedMarketingCampaign(tx, campaignId);
    const [updated] = await tx.update(marketingRecipients).set({ status, leaseId: null, claimedAt: null, lastError: error || null, ...(status === "sent" ? { sentAt: new Date().toISOString() } : {}) })
      .where(and(eq(marketingRecipients.id, recipientId), eq(marketingRecipients.status, "sending"), eq(marketingRecipients.leaseId, leaseId))).returning({ id: marketingRecipients.id });
    if (updated) {
      await refreshMarketingCounts(tx, campaignId);
      if (status === "failed") await tx.update(marketingCampaigns).set({ lastError: error }).where(eq(marketingCampaigns.id, campaignId));
    }
  });
}

async function processCampaign(input: MarketingCampaign): Promise<void> {
  const delivery = await claimMarketingDelivery(input.id).catch(error => {
    if (error instanceof MarketingActionError && error.status === 404) return null;
    throw error;
  });
  if (!delivery) return;
  const { campaign, recipient, leaseId } = delivery;
  try {
    // Recheck at delivery time as well: this covers old prepared lists and an
    // account promoted to admin or unsubscribed after preparation.
    const reason = await recipientBlockReason(db, recipient.email, campaign.createdByEmail);
    if (reason) { await finishMarketingDelivery(campaign.id, recipient.id, leaseId, "cancelled", reason); return; }
    const rendered = await renderMarketingEmail(campaign, recipient.email);
    const [stillClaimed] = await db.select({ id: marketingRecipients.id }).from(marketingRecipients).where(and(eq(marketingRecipients.id, recipient.id), eq(marketingRecipients.status, "sending"), eq(marketingRecipients.leaseId, leaseId)));
    if (!stillClaimed) return;
    const digest = createHash("sha256").update(`${campaign.id}:${recipient.email}`).digest("hex").slice(0, 32);
    const result = await emailService.sendEmail({ to: recipient.email, subject: rendered.subject, html: rendered.html, messageId: `<marketing-${digest}@buybit.local>` });
    if (!result.success) throw new Error(result.error || "SMTP delivery failed");
    await finishMarketingDelivery(campaign.id, recipient.id, leaseId, "sent");
  } catch (error: any) {
    await finishMarketingDelivery(campaign.id, recipient.id, leaseId, "failed", String(error?.message || "Delivery failed").slice(0, 1000));
  }
}

let processing = false;
export async function processMarketingCampaigns(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    const active = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.status, "sending"));
    for (const campaign of active) await processCampaign(campaign);
  } finally {
    processing = false;
  }
}
