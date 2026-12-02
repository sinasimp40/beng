import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../db";
import { emailService } from "../email";
import { storage } from "../storage";
import { marketingCampaigns, marketingRecipients, marketingUnsubscribes, orders, products, users } from "@shared/schema";
import type { MarketingCampaign, Product } from "@shared/schema";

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
  try {
    email = normalizeEmail(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch (error) {
    return null;
  }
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
  const [shopName, items, token] = await Promise.all([
    storage.getSetting("shop_name"),
    selectedMarketingProducts(campaign),
    unsubscribeToken(recipientEmail),
  ]);
  const unsubscribeUrl = `${siteOrigin}/api/marketing/unsubscribe?token=${encodeURIComponent(token)}`;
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
    unsubscribeUrl,
    themeColor: "#0f766e",
    themeRgba: "rgba(15,118,110,.12)",
  };
  let html = campaign.htmlContent;
  let subject = campaign.subject;
  for (const [key, value] of Object.entries(values)) {
    html = html.replace(new RegExp(`{{${key}}}`, "g"), value);
    subject = subject.replace(new RegExp(`{{${key}}}`, "g"), value);
  }
  if (!/{{unsubscribeUrl}}/.test(campaign.htmlContent)) {
    html += `<p style="margin:32px 0 0;color:#6b7280;font-size:12px;text-align:center"><a href="${unsubscribeUrl}" style="color:#6b7280">Unsubscribe from product updates</a></p>`;
  }
  return { subject, html };
}

export async function prepareMarketingRecipients(campaign: MarketingCampaign): Promise<number> {
  const statuses = parseStringArray(campaign.targetStatuses, MARKETING_STATUSES);
  if (!statuses.length) throw new Error("Choose at least one order status");

  const [matchingOrders, registeredUsers, unsubscribedRows] = await Promise.all([
    db.select({ email: orders.email, status: orders.status }).from(orders).where(inArray(orders.status, statuses)),
    db.select({ email: users.email, banned: users.banned }).from(users),
    db.select({ email: marketingUnsubscribes.email }).from(marketingUnsubscribes),
  ]);
  const blocked = new Set(registeredUsers.filter(user => user.banned === 1).map(user => user.email.trim().toLowerCase()));
  const unsubscribed = new Set(unsubscribedRows.map(row => row.email));
  const recipients = new Map<string, Set<string>>();
  for (const order of matchingOrders) {
    const email = normalizeEmail(order.email);
    if (!email || blocked.has(email) || unsubscribed.has(email)) continue;
    const statusesForEmail = recipients.get(email) || new Set<string>();
    statusesForEmail.add(order.status);
    recipients.set(email, statusesForEmail);
  }

  for (const [email, matched] of recipients) {
    const existing = await db.select({ id: marketingRecipients.id }).from(marketingRecipients)
      .where(and(eq(marketingRecipients.campaignId, campaign.id), eq(marketingRecipients.email, email)))
      .limit(1);
    if (!existing.length) {
      await db.insert(marketingRecipients).values({
        campaignId: campaign.id,
        email,
        matchedStatuses: JSON.stringify([...matched]),
        status: "pending",
        nextAttemptAt: new Date().toISOString(),
      }).onConflictDoNothing();
    }
  }

  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(marketingRecipients)
    .where(eq(marketingRecipients.campaignId, campaign.id));
  await db.update(marketingCampaigns).set({
    recipientCount: Number(count || 0),
    status: "prepared",
    updatedAt: new Date().toISOString(),
    lastError: null,
  }).where(eq(marketingCampaigns.id, campaign.id));
  return Number(count || 0);
}

function manilaDayStart(): string {
  const offset = 8 * 60 * 60 * 1000;
  const manila = new Date(Date.now() + offset);
  return new Date(Date.UTC(manila.getUTCFullYear(), manila.getUTCMonth(), manila.getUTCDate()) - offset).toISOString();
}

async function processCampaign(campaign: MarketingCampaign): Promise<void> {
  const [{ count: sentToday }] = await db.select({ count: sql<number>`count(*)::int` }).from(marketingRecipients)
    .where(and(
      eq(marketingRecipients.campaignId, campaign.id),
      eq(marketingRecipients.status, "sent"),
      gte(marketingRecipients.sentAt, manilaDayStart()),
    ));
  if (Number(sentToday || 0) >= campaign.dailyLimit) return;

  const now = new Date();
  const nowIso = now.toISOString();
  const leaseExpiry = new Date(now.getTime() - LEASE_TIMEOUT_MS).toISOString();
  // A stale SMTP attempt has an unknown outcome. Mark it failed for review
  // instead of retrying it and risking a duplicate message.
  const stale = await db.update(marketingRecipients).set({
    status: "failed", leaseId: null, claimedAt: null,
    lastError: "Delivery outcome is uncertain after a worker interruption; it was not retried automatically.",
  }).where(and(
    eq(marketingRecipients.campaignId, campaign.id),
    eq(marketingRecipients.status, "sending"),
    lte(marketingRecipients.claimedAt, leaseExpiry),
  )).returning({ id: marketingRecipients.id });
  if (stale.length) {
    await db.update(marketingCampaigns).set({ failedCount: sql`${marketingCampaigns.failedCount} + ${stale.length}`, updatedAt: nowIso }).where(eq(marketingCampaigns.id, campaign.id));
  }
  // Atomically reserve this campaign's next delivery slot across all PM2
  // workers, preventing concurrent workers from bypassing the delay.
  const nextSendAt = new Date(now.getTime() + campaign.sendDelaySeconds * 1000).toISOString();
  const [sendSlot] = await db.update(marketingCampaigns).set({ nextSendAt, updatedAt: nowIso })
    .where(and(
      eq(marketingCampaigns.id, campaign.id),
      eq(marketingCampaigns.status, "sending"),
      or(isNull(marketingCampaigns.nextSendAt), lte(marketingCampaigns.nextSendAt, nowIso)),
    )).returning({ id: marketingCampaigns.id });
  if (!sendSlot) return;
  const [recipient] = await db.select().from(marketingRecipients)
    .where(and(
      eq(marketingRecipients.campaignId, campaign.id),
      eq(marketingRecipients.status, "pending"),
      lte(marketingRecipients.nextAttemptAt, nowIso),
    ))
    .orderBy(asc(marketingRecipients.createdAt))
    .limit(1);
  if (!recipient) {
    const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(marketingRecipients)
      .where(and(eq(marketingRecipients.campaignId, campaign.id), inArray(marketingRecipients.status, ["pending", "sending"])));
    if (Number(count || 0) === 0) {
      await db.update(marketingCampaigns).set({ status: "completed", completedAt: nowIso, updatedAt: nowIso })
        .where(and(eq(marketingCampaigns.id, campaign.id), eq(marketingCampaigns.status, "sending")));
    }
    return;
  }

  const leaseId = randomUUID();
  const [claimed] = await db.update(marketingRecipients).set({
    status: "sending",
    leaseId,
    claimedAt: nowIso,
    attempts: sql`${marketingRecipients.attempts} + 1`,
    lastError: null,
  }).where(and(
    eq(marketingRecipients.id, recipient.id),
    eq(marketingRecipients.status, recipient.status),
    lte(marketingRecipients.nextAttemptAt, nowIso),
  )).returning();
  if (!claimed) return;

  try {
    const [unsubscribed] = await db.select({ id: marketingUnsubscribes.id }).from(marketingUnsubscribes)
      .where(eq(marketingUnsubscribes.email, claimed.email)).limit(1);
    if (unsubscribed) {
      await db.update(marketingRecipients).set({ status: "cancelled", leaseId: null, claimedAt: null })
        .where(and(eq(marketingRecipients.id, claimed.id), eq(marketingRecipients.leaseId, leaseId)));
      return;
    }
    const rendered = await renderMarketingEmail(campaign, claimed.email);
    const digest = createHash("sha256").update(`${campaign.id}:${claimed.email}`).digest("hex").slice(0, 32);
    const result = await emailService.sendEmail({
      to: claimed.email,
      subject: rendered.subject,
      html: rendered.html,
      messageId: `<marketing-${digest}@buybit.local>`,
    });
    if (!result.success) throw new Error(result.error || "SMTP delivery failed");
    await db.update(marketingRecipients).set({ status: "sent", sentAt: new Date().toISOString(), leaseId: null, claimedAt: null })
      .where(and(eq(marketingRecipients.id, claimed.id), eq(marketingRecipients.leaseId, leaseId)));
    await db.update(marketingCampaigns).set({ sentCount: sql`${marketingCampaigns.sentCount} + 1`, updatedAt: new Date().toISOString() })
      .where(eq(marketingCampaigns.id, campaign.id));
  } catch (error: any) {
    const message = String(error?.message || "Delivery failed").slice(0, 1000);
    await db.update(marketingRecipients).set({ status: "failed", leaseId: null, claimedAt: null, lastError: message })
      .where(and(eq(marketingRecipients.id, claimed.id), eq(marketingRecipients.leaseId, leaseId)));
    await db.update(marketingCampaigns).set({
      failedCount: sql`${marketingCampaigns.failedCount} + 1`,
      lastError: message,
      updatedAt: new Date().toISOString(),
    }).where(eq(marketingCampaigns.id, campaign.id));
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
