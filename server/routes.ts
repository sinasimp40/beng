import { type Express, type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { createHash, randomBytes } from "node:crypto";
import { InsufficientStockError, storage } from "./storage";
import { db } from "./db";
import { insertProductSchema, insertOrderSchema, insertEmailTemplateSchema, registerUserSchema, loginUserSchema, changePasswordSchema, adminUpdateUserSchema, type SafeUser, type BackupProgress, databaseBackupSettingsSchema, type CreditTransaction, referralLinks, referralVisits, marketingCampaigns, marketingRecipients, marketingUnsubscribes, products, orders, orderItems, users } from "@shared/schema";
import { z } from "zod";
import { and, asc, desc, eq, sql, inArray } from "drizzle-orm";
import { nowPaymentsService } from "./nowpayments";
import { PAYMENT_CURRENCIES } from "@shared/payment-currencies";
import { emailService } from "./email";
import { creditStorage, CreditOperationError, InsufficientCreditError } from "./creditStorage";
import { verifyRecaptcha, hashPassword, verifyPassword, generateSessionToken, needsRehash } from "./auth";
import { exportDatabase, importDatabase, generateJobId, encryptToken, decryptToken, scheduleAutoBackup, initializeEncryption, getApplicationSigningKey } from "./services/databaseBackupService";
import { testTelegramConnection, sendBackupToTelegram, sendOrderNotification, sendCreditTopupNotification, sendReferralVisitNotification } from "./services/telegramService";
import { clearThemeCache } from "./themeInjector";
import { validateGitHubRepo, checkForUpdates, applyUpdate, verifyRepoFingerprint, generateRepoFingerprint, getLatestProgress, clearProgress } from "./services/updateService";
import { checkAccessKey, clearMiraiApiKey, forwardAccessApi, forwardAnthropicAccessApi, forwardAccessInstaller, getMiraiBalance, getMiraiModelCatalog, getMiraiPackages, getMiraiPackagesForAccessCatalog, miraiCodes, miraiConfigured, newProviderIdempotencyKey, previewAccessCode, proxyPublicApi, providerCategory, providerDefaultPrice, providerDescription, providerProductName, miraiPackageStock, purchaseMiraiPackage, redeemAccessCode, renewAccessCode, saveMiraiApiKey, isMiraiProduct, publicMiraiPackageMetadata } from "./mirai";
import { checkVietcodKey, clearVietcodApiKey, deriveVietcodSetupProfile, forwardVietcodAnthropicApi, forwardVietcodApi, getVietcodBalance, getVietcodCatalog, getVietcodGatewayStatus, getVietcodOrder, isManagedProviderProduct, isVietcodOrderDeliverable, isVietcodProduct, newVietcodIdempotencyKey, normalizeVietcodDescription, parseVietcodSetupProfile, purchaseVietcodPackage, quoteVietcodPackage, saveVietcodApiKey, vietcodCategory, vietcodConfigured, vietcodDefaultPrice, vietcodDeliveryText, vietcodKeyHash, vietcodPackageStock, vietcodProductDescription, vietcodProductName, type VietcodSetupProfile } from "./vietcod";
import { checkAccessProviders } from "./access-key-detection";
import { checkMiraiSubKey, CreditAccessError, forwardMiraiSubAnthropicApi, forwardMiraiSubApi, getMiraiSubCatalog, getMiraiSubGatewayStatus, getMiraiSubHistory, isMiraiSubCode, normalizeCreditHistory, previewMiraiSubCode, redeemMiraiSubCode } from "./miraisub";
import type { CreditTopup, Order, Product } from "@shared/schema";
import { naturalProductCompare } from "@shared/product-sort";
import { isStorefrontProduct, toPublicProduct, toAdminProduct, fromAdminProductInput, toCustomerOrder, toCustomerPaymentStatus } from "./public-data";
import { publicMediaResponse } from "./media-gateway";
import { createPaymentAccessToken, verifyPaymentAccessToken } from "./payment-access";
import { adminTrackingPredicate, sanitizeTracking, visitorTracking } from "./visitor-tracking";
import { accessGatewayLimiter, apiLimiter, authLimiter, imageUploadLimiter, paymentLimiter, checkBruteForce, recordFailedLogin, recordSuccessfulLogin } from "./security";
import { deleteUploadedImage, isGeneratedImageName, listUploadedImages, saveUploadedImage, saveUploadedImageStream } from "./imageStorage";
import { deleteMarketingCampaign, emailFromUnsubscribeToken, MarketingActionError, MARKETING_STATUSES, marketingOrigin, prepareMarketingRecipients, processMarketingCampaigns, removeMarketingRecipient, renderMarketingEmail, sanitizeMarketingHtml, saveMarketingRecipient, transitionMarketingCampaign } from "./services/marketingService";
import { addManualBlock, clearAutomaticBlocksForOrder, createCheckoutAttempt, findBlock, getSecurityConfig, isTopupConfirming, normalizeSupportTelegram, removeSecurityBlock, updateSecurityDefaults, type BlockAlert, type CheckoutIdentity } from "./services/checkoutSecurity";

const usageCookieNames = new Set<string>();

function isSafeLocalDestination(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") && !/[\u0000-\u001f\u007f]/.test(value);
}

function getManilaPeriodBoundaries(now = new Date()) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const manilaDate = new Date(now.getTime() + offsetMs);
  const manilaMidnightUtc = Date.UTC(manilaDate.getUTCFullYear(), manilaDate.getUTCMonth(), manilaDate.getUTCDate());
  const dayStart = new Date(manilaMidnightUtc - offsetMs);
  const mondayOffset = (new Date(manilaMidnightUtc).getUTCDay() + 6) % 7;
  const weekStart = new Date(manilaMidnightUtc - mondayOffset * 24 * 60 * 60 * 1000 - offsetMs);
  const monthStart = new Date(Date.UTC(manilaDate.getUTCFullYear(), manilaDate.getUTCMonth(), 1) - offsetMs);
  return { day: dayStart.toISOString(), week: weekStart.toISOString(), month: monthStart.toISOString() };
}

function referralVisitorIp(req: Request): string {
  return visitorTracking(req).ipAddress || "Unavailable";
}

function referralVisitorCountry(req: Request): string {
  return visitorTracking(req).country || "Unavailable";
}

async function notifyReferralVisit(link: { id: string; label: string; code: string }, req: Request): Promise<void> {
  try {
    const encryptedToken = await storage.getSetting("telegram_bot_token");
    const channelId = await storage.getSetting("telegram_channel_id");
    if (!encryptedToken || !channelId) return;
    const botToken = decryptToken(encryptedToken);
    if (!botToken) return;
    const { day } = getManilaPeriodBoundaries();
    const [linkCount, totalCount] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(referralVisits).where(and(eq(referralVisits.referralLinkId, link.id), sql`${referralVisits.visitedAt} >= ${day}`)),
      db.select({ count: sql<number>`count(*)::int` }).from(referralVisits).where(sql`${referralVisits.visitedAt} >= ${day}`),
    ]);
    const result = await sendReferralVisitNotification(botToken, channelId, {
      label: link.label, code: link.code,
      linkDailyVisits: Number(linkCount[0]?.count || 0), totalDailyVisits: Number(totalCount[0]?.count || 0),
      ipAddress: referralVisitorIp(req), country: referralVisitorCountry(req),
    });
    if (!result.success) console.error("Referral Telegram visit notification failed:", result.message);
  } catch (error) {
    console.error("Referral Telegram visit notification error:", error);
  }
}

function forwardUsageSessionCookie(upstream: globalThis.Response, res: import("express").Response) {
  const cookies = typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [upstream.headers.get("set-cookie")].filter((value): value is string => Boolean(value));
  const localCookies = cookies.map(cookie => {
    const name = cookie.slice(0, cookie.indexOf("=")).trim();
    if (name) usageCookieNames.add(name);
    let local = cookie.replace(/;\s*domain=[^;]*/ig, "").replace(/;\s*path=[^;]*/ig, "; Path=/api/access").replace(/;\s*samesite=[^;]*/ig, "; SameSite=Lax");
    if (!/;\s*path=/i.test(local)) local += "; Path=/api/access";
    if (!/;\s*samesite=/i.test(local)) local += "; SameSite=Lax";
    return local;
  });
  if (localCookies.length) res.setHeader("Set-Cookie", localCookies);
}

function forwardedUsageCookie(cookieHeader?: string): string | undefined {
  if (!cookieHeader) return undefined;
  const allowed = cookieHeader.split(";").map(part => part.trim()).filter(part => usageCookieNames.has(part.slice(0, part.indexOf("="))));
  return allowed.length ? allowed.join("; ") : undefined;
}

async function getTokenGatewayStatus(): Promise<PublicServiceStatus> {
  try {
    const response = await fetch("https://api.miraiapi.com/v1/models", {
      headers: { Accept: "application/json", "User-Agent": "BuyBit-Status-Check/1.0" },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 429) {
      return { status: "degraded", message: "Token access is reachable but currently rate-limited", configured: true };
    }
    if (response.status >= 500 || response.status === 404) {
      return { status: "down", message: "Token access endpoint is unavailable", configured: true };
    }
    // A 401/403 is expected because this lightweight probe does not send a key.
    // It confirms the upstream gateway responds without consuming customer quota.
    return { status: "operational", message: "Token access endpoint is reachable", configured: true };
  } catch {
    return { status: "down", message: "Token access is unreachable or timed out", configured: true };
  }
}

type PublicServiceStatus = {
  status: "operational" | "degraded" | "down" | "unconfigured";
  message: string;
  configured?: boolean;
};

async function getSystemStatusSnapshot() {
  const statuses: Record<string, PublicServiceStatus> = {
    server: { status: "operational", message: "Server is running" },
  };

  // Keep the two gateway probes independent: one upstream being down must not
  // hide the current health of the other.
  const [tokenApi, creditApi] = await Promise.all([
    getTokenGatewayStatus(),
    getMiraiSubGatewayStatus(),
  ]);
  statuses.tokenApi = tokenApi;
  statuses.creditApi = creditApi;
  // Keep provider identities private in the public health response.
  const additionalApi = await getVietcodGatewayStatus();
  statuses.additionalApi = {
    ...additionalApi,
    message: additionalApi.message.replaceAll("Unlimited AI API", "Unlimited AI access"),
  };

  try {
    if (nowPaymentsService.isConfigured()) {
      const apiStatus = await nowPaymentsService.getApiStatus();
      statuses.payment = {
        status: apiStatus.message === "OK" ? "operational" : "degraded",
        message: apiStatus.message === "OK" ? "Payment gateway is operational" : `Payment gateway: ${apiStatus.message}`,
        configured: true,
      };
    } else {
      statuses.payment = { status: "unconfigured", message: "Payment gateway not configured", configured: false };
    }
  } catch (error: any) {
    statuses.payment = { status: "down", message: error.message || "Payment gateway unreachable", configured: nowPaymentsService.isConfigured() };
  }

  try {
    await storage.getAllProducts();
    statuses.database = { status: "operational", message: "Database is connected" };
  } catch (error: any) {
    statuses.database = { status: "down", message: error.message || "Database unreachable" };
  }

  const [smtpHost, smtpUser] = await Promise.all([
    storage.getSetting("smtp_host"),
    storage.getSetting("smtp_user"),
  ]);
  statuses.email = smtpHost && smtpUser
    ? { status: "operational", message: "SMTP configured", configured: true }
    : { status: "unconfigured", message: "SMTP not configured", configured: false };

  statuses.websocket = { status: "operational", message: `${productSubscribers.size + statusSubscribers.size} active connections` };

  const values = Object.values(statuses);
  const overall = values.some(service => service.status === "down")
    ? "degraded"
    : values.every(service => service.status === "operational" || service.status === "unconfigured")
      ? "operational"
      : "degraded";

  return { overall, services: statuses, timestamp: Date.now() };
}

const installerApps = new Set(["vietcode", "claude-code", "codex", "openclaw", "opencode", "hermes"]);

function publicAccessOrigin(req: Request): string {
  // Set PUBLIC_APP_ORIGIN only when you want to pin a canonical public domain. Otherwise the current request origin is used automatically.
  const configured = process.env.PUBLIC_APP_ORIGIN?.trim();
  if (configured && /^https?:\/\/[^\s/?#]+$/i.test(configured)) return configured.replace(/\/+$/, "");

  // The app trusts exactly one reverse-proxy hop. Validate Host before
  // reflecting it into an installer script to avoid header-injection output.
  const host = req.get("host")?.trim();
  if (!host || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) {
    throw new Error("A valid public host is required for the installer");
  }
  return `${req.protocol === "https" ? "https" : "http"}://${host}`;
}

function isSameOriginBrowserRequest(req: Request): boolean {
  // Require browser mutations to identify this site as their origin. This is
  // CSRF protection, not proof against scripts that can forge HTTP headers.
  const configured = process.env.PUBLIC_APP_ORIGIN?.trim().replace(/\/+$/, "");
  const host = req.get("host")?.trim();
  const allowed = new Set<string>();
  if (configured && /^https?:\/\/[^\s/?#]+$/i.test(configured)) allowed.add(configured.toLowerCase());
  if (host && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host) && (req.protocol === "https" || req.protocol === "http")) {
    allowed.add(`${req.protocol}://${host}`.toLowerCase());
  }
  const origin = req.get("origin")?.trim().replace(/\/+$/, "").toLowerCase();
  if (origin && allowed.has(origin)) return true;
  const referer = req.get("referer")?.trim();
  if (referer) {
    try {
      return allowed.has(new URL(referer).origin.toLowerCase());
    } catch {
      return false;
    }
  }
  return false;
}

function requireSameOriginBrowserMutation(req: Request, res: Response, next: NextFunction) {
  if (isSameOriginBrowserRequest(req)) return next();
  return res.status(403).json({ error: "Request must come from this site" });
}

function isSuspiciousCheckoutEmail(email: string): boolean {
  if (process.env.NODE_ENV !== "production") return false;
  const value = email.trim().toLowerCase();
  const [local = "", domain = ""] = value.split("@");
  return domain === "example.com" || domain.endsWith(".test") ||
    /(?:xss|sql|probe|payload|ipntest|mass|test-order)/i.test(local);
}

function rewriteInstaller(text: string, origin: string): string {
  return text
    .replaceAll("https://api.miraiapi.com/api/mirai/install", `${origin}/api/access/install`)
    .replaceAll("https://api.miraiapi.com/v1", `${origin}/v1`)
    .replaceAll("https://api.miraiapi.com", origin);
}

function hslToHex(h: number, s: number, l: number): string {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

function hslToRgba(h: number, s: number, l: number, alpha: number = 1): string {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color);
  };
  return `rgba(${f(0)}, ${f(8)}, ${f(4)}, ${alpha})`;
}

async function getThemeColors(): Promise<{ hex: string; rgba02: string; rgba01: string; rgba04: string }> {
  const h = parseInt(await storage.getSetting("theme_primary_hue") || "185");
  const s = parseInt(await storage.getSetting("theme_primary_saturation") || "80");
  const l = parseInt(await storage.getSetting("theme_primary_lightness") || "50");
  return {
    hex: hslToHex(h, s, l),
    rgba02: hslToRgba(h, s, l, 0.2),
    rgba01: hslToRgba(h, s, l, 0.1),
    rgba04: hslToRgba(h, s, l, 0.4),
  };
}

async function notifyTelegramOrder(order: Order, isStatusChange: boolean = false): Promise<void> {
  try {
    const encryptedToken = await storage.getSetting("telegram_bot_token");
    const channelId = await storage.getSetting("telegram_channel_id");
    
    if (!encryptedToken || !channelId) {
      return;
    }
    
    const botToken = decryptToken(encryptedToken);
    if (!botToken) {
      return;
    }
    
    await sendOrderNotification(botToken, channelId, order, isStatusChange);
  } catch (error) {
    console.error('Failed to send Telegram order notification:', error);
  }
}

function customerTopup({ ipAddress, country, ...topup }: CreditTopup) {
  return topup;
}

async function releaseConfirmedTopup(topup: CreditTopup) {
  if (!isTopupConfirming(topup)) return;
  // Credit settlement is already committed. Security housekeeping must never
  // fail a payment or cause an IPN retry.
  try {
    await clearAutomaticBlocksForOrder({
      userId: topup.userId, email: topup.userEmail, ipAddress: topup.ipAddress, createdAt: topup.createdAt,
    });
  } catch {
    console.error("Could not release an automatic top-up block");
  }
}

async function reconcileTopup(...args: Parameters<typeof creditStorage.applyTopupGatewayStatus>) {
  const result = await creditStorage.applyTopupGatewayStatus(...args);
  if (result.confirmationStarted) await releaseConfirmedTopup(result.topup);
  return result;
}

async function notifyTelegramSecurityBlock(
  alerts: BlockAlert[],
  identity: CheckoutIdentity,
): Promise<void> {
  // Administrators are deliberately excluded before obtaining or sending any tracking data.
  if (!alerts.length || identity.role === "admin") return;
  try {
    const encryptedToken = await storage.getSetting("telegram_bot_token");
    const channelId = await storage.getSetting("telegram_channel_id");
    if (!encryptedToken || !channelId) return;
    const botToken = decryptToken(encryptedToken);
    if (!botToken) return;
    const { block, attempts } = alerts[0];
    const references = [...new Set(alerts.flatMap(alert => alert.attempts.map(row => row.reference)))];
    const durationMinutes = Math.max(1, Math.ceil((Date.parse(block.expiresAt) - Date.parse(block.createdAt)) / 60_000));
    const durationLabel = durationMinutes % 1440 === 0 ? `${durationMinutes / 1440} day(s)` : durationMinutes % 60 === 0 ? `${durationMinutes / 60} hour(s)` : `${durationMinutes} minute(s)`;
    const message = [
      "🛡️ AUTOMATIC SECURITY BLOCK",
      "━━━━━━━━━━━━━━━━━━━━━",
      ...alerts.map(alert => `📦 ${alert.block.target === "ip" ? "IP" : "Account"} · ${alert.attempts.length} unconfirmed attempts`),
      `🆔 Recent order / top-up IDs: ${references.slice(0, 10).join(", ")}`,
      `⏱️ Block duration: ${durationLabel}`,
      `🌐 IP: ${identity.ip || "Unavailable"}`,
      `📧 Email: ${identity.email || "Unavailable"}`,
      `📍 Country: ${attempts[0].country || "Unavailable"}`,
      `🕐 ${new Date().toISOString()}`,
    ].join("\n");
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: channelId, text: message }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) console.error("Security-block Telegram notification failed:", response.status);
  } catch (error) {
    console.error("Security-block Telegram notification error:", error);
  }
}

function getDefaultForgotPasswordTemplate(themeColor: string = "#06b6d4", themeRgba02: string = "rgba(6, 182, 212, 0.2)", themeRgba01: string = "rgba(6, 182, 212, 0.1)", themeRgba04: string = "rgba(6, 182, 212, 0.4)"): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Reset Your Password</title>
</head>
<body style="margin: 0; padding: 0; background-color: #0a0a0a; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="min-width: 100%; background-color: #0a0a0a;">
    <tr>
      <td align="center" style="padding: 40px 20px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 600px; background: linear-gradient(135deg, #111111 0%, #1a1a1a 100%); border-radius: 16px; border: 1px solid ${themeRgba02}; overflow: hidden;">
          <tr>
            <td style="background: linear-gradient(90deg, ${themeRgba02} 0%, ${themeRgba01} 100%); padding: 32px 40px; border-bottom: 1px solid ${themeRgba01};">
              <h1 style="margin: 0; font-size: 28px; font-weight: 700; color: ${themeColor}; letter-spacing: -0.5px;">{{shopName}}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding: 40px;">
              <div style="text-align: center; margin-bottom: 32px;">
                <h2 style="margin: 0 0 8px; font-size: 24px; font-weight: 600; color: #ffffff;">Password Reset Request</h2>
                <p style="margin: 0; font-size: 14px; color: #9ca3af;">We received a request to reset your password</p>
              </div>
              <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #d1d5db;">Hello,<br><br>We received a request to reset your password for your account. Click the button below to create a new password.</p>
              <div style="text-align: center; margin: 32px 0;">
                <a href="{{resetLink}}" style="display: inline-block; padding: 16px 48px; background: ${themeColor}; color: #000000; font-size: 16px; font-weight: 600; text-decoration: none; border-radius: 8px; box-shadow: 0 4px 14px ${themeRgba04};">Reset Password</a>
              </div>
              <p style="margin: 24px 0; font-size: 14px; line-height: 1.6; color: #9ca3af;">If the button doesn't work, copy and paste this link into your browser:</p>
              <p style="margin: 0 0 24px; padding: 16px; background: ${themeRgba01}; border-radius: 8px; font-size: 12px; color: ${themeColor}; word-break: break-all; border: 1px solid ${themeRgba02};">{{resetLink}}</p>
              <div style="margin-top: 32px; padding-top: 24px; border-top: 1px solid rgba(255, 255, 255, 0.1);">
                <p style="margin: 0; font-size: 14px; color: #6b7280;"><strong style="color: #9ca3af;">Security Notice:</strong><br>This link will expire in 1 hour. If you didn't request a password reset, please ignore this email or contact support if you have concerns.</p>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding: 24px 40px; background: rgba(0, 0, 0, 0.3); border-top: 1px solid rgba(255, 255, 255, 0.05);">
              <p style="margin: 0; font-size: 12px; color: #6b7280; text-align: center;">This is an automated message, please do not reply.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// Session storage for authentication
type AuthSession = { userId: string; email: string; role: string; passwordHash: string; expiresAt: Date };
const sessions = new Map<string, AuthSession>();
// Track sessions by userId for single session enforcement
const userSessions = new Map<string, Set<string>>();
// WebSocket connections for session invalidation notifications (token -> WebSocket)
const sessionSubscribers = new Map<string, Set<WebSocket>>();
const paymentSocketSessions = new WeakMap<WebSocket, AuthSession>();
const creditSubscribers = new Map<WebSocket, { userId: string; role: string }>();

// Authenticated WebSocket connections bound to their session token, so we can
// force-close privileged streams when the session is revoked/expired.
const sessionWsByToken = new Map<string, Set<WebSocket>>();

function registerSessionWs(token: string, ws: WebSocket) {
  let set = sessionWsByToken.get(token);
  if (!set) {
    set = new Set();
    sessionWsByToken.set(token, set);
  }
  set.add(ws);
  const cleanup = () => {
    const s = sessionWsByToken.get(token);
    if (s) {
      s.delete(ws);
      if (s.size === 0) sessionWsByToken.delete(token);
    }
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
}

function closeSessionWsForToken(token: string) {
  const set = sessionWsByToken.get(token);
  if (!set) return;
  set.forEach((ws) => {
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(4401, "session revoked");
      }
    } catch {}
  });
  sessionWsByToken.delete(token);
}

// Wrap sessions.delete so revocation always force-closes bound private WS streams.
const _origSessionsDelete = sessions.delete.bind(sessions);
sessions.delete = (token: string) => {
  const session = sessions.get(token);
  for (const ws of sessionSubscribers.get(token) || []) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "session_invalidated", reason: "session_revoked" }));
  }
  sessionSubscribers.delete(token);
  closeSessionWsForToken(token);
  if (session) {
    const tokens = userSessions.get(session.userId);
    tokens?.delete(token);
    if (tokens?.size === 0) userSessions.delete(session.userId);
  }
  return _origSessionsDelete(token);
};

// Cleanup expired sessions periodically (this now also closes their private WS).
const sessionCleanupInterval = setInterval(() => {
  const now = new Date();
  Array.from(sessions.entries()).forEach(([token, session]) => {
    if (session.expiresAt < now) {
      sessions.delete(token);
    }
  });
}, 60000); // Run every minute
sessionCleanupInterval.unref();

// Store active payment subscriptions for real-time updates
const paymentSubscriptions = new Map<string, Set<WebSocket>>();
// Store WebSocket clients for admin order updates
const orderSubscribers = new Set<WebSocket>();
// Store WebSocket clients for product updates
const productSubscribers = new Set<WebSocket>();
// Store WebSocket clients for theme updates (all visitors)
const themeSubscribers = new Set<WebSocket>();
// Store WebSocket clients for review updates
const reviewSubscribers = new Set<WebSocket>();
// Admin-only subscribers for immediate referral visit count updates.
const referralSubscribers = new Set<WebSocket>();
const statusSubscribers = new Set<WebSocket>();
// Lock for processing completed orders (prevents duplicate email/stock consumption)
const processingOrders = new Set<string>();

const checkoutItemsSchema = z.array(z.object({
  productId: z.string().min(1).max(200),
  quantity: z.coerce.number().int().min(1).max(100),
})).min(1).max(50);

const marketingCampaignInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(200),
  htmlContent: z.string().trim().min(1).max(100_000),
  // An empty product list is an intentional custom-template campaign. Product
  // campaigns still validate every selected id below.
  productIds: z.array(z.string().min(1).max(200)).max(50),
  targetStatuses: z.array(z.enum(MARKETING_STATUSES)).min(1).max(MARKETING_STATUSES.length),
  sendDelaySeconds: z.number().int().min(30).max(3600),
  dailyLimit: z.number().int().min(1).max(500),
  consentAcknowledged: z.boolean(),
});

async function ensureMarketingOrigin(req: Request): Promise<string | null> {
  const existing = await marketingOrigin();
  if (existing) return existing;
  const host = req.get("host")?.trim();
  const forwardedProto = req.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (!host || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) return null;
  const origin = `${forwardedProto === "https" || req.secure ? "https" : "http"}://${host}`;
  if (!origin.startsWith("https://")) return null;
  await storage.setSetting("marketing_public_origin", origin);
  return origin;
}

// Delivery state is owned by the lease-aware fulfillment methods. Keeping
// these fields out of the generic admin patch route prevents a manual edit
// from completing or restarting an order around an active delivery lease.
const adminOrderUpdateSchema = insertOrderSchema.partial().omit({
  status: true,
  sentStock: true,
  deliveryStatus: true,
  deliveryAttemptedAt: true,
  deliveryAttempts: true,
  deliveryLeaseId: true,
  deliveryLastError: true,
  deliveryRetryCount: true,
  deliveryLastRetriedAt: true,
  deliveryLastRetriedBy: true,
  deliveryLastRetriedByEmail: true,
  ipAddress: true,
  country: true,
});

function getRequestSession(req: Request) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) return undefined;
  const token = authHeader.substring(7);
  const session = sessions.get(token);
  if (!session || session.expiresAt < new Date()) {
    sessions.delete(token);
    return undefined;
  }
  return { token, session };
}

// Authorization uses the current account, including password/role/email changes
// made through imports or another worker, rather than trusting a stale login snapshot.
async function validateSessionWithUser(token: string): Promise<{ session: AuthSession; user: NonNullable<Awaited<ReturnType<typeof storage.getUser>>> } | undefined> {
  const session = sessions.get(token);
  if (!session) return undefined;
  if (session.expiresAt <= new Date()) { sessions.delete(token); return undefined; }
  const user = await storage.getUser(session.userId);
  if (!user || user.banned === 1 || user.role !== session.role || user.email !== session.email || user.password !== session.passwordHash) {
    invalidateUserSessions(session.userId);
    return undefined;
  }
  return sessions.get(token) === session ? { session, user } : undefined;
}

async function validateSession(token: string): Promise<AuthSession | undefined> {
  return (await validateSessionWithUser(token))?.session;
}

async function canAccessOrder(order: Order, session?: AuthSession, accessToken?: unknown): Promise<boolean> {
  if (session && (session.role === "admin" || order.userId === session.userId)) return true;
  // Account orders always require that account's active session. Guest receipts
  // authorize only their own payment, never other orders sharing the same email.
  return !order.userId && Boolean(order.paymentId) && verifyPaymentAccessToken(
    accessToken, order.paymentId!, await getApplicationSigningKey("payment-access"),
  );
}

function broadcastCreditUpdate(transaction: CreditTransaction) {
  creditSubscribers.forEach((subscriber, ws) => {
    if (
      ws.readyState === WebSocket.OPEN &&
      (subscriber.role === "admin" || subscriber.userId === transaction.userId)
    ) {
      ws.send(JSON.stringify({
        type: "credit_updated",
        transaction: subscriber.role === "admin"
          ? transaction
          : toCustomerCreditTransaction(transaction),
      }));
    }
  });
}

function toCustomerCreditTransaction(transaction: CreditTransaction) {
  return {
    id: transaction.id,
    userId: transaction.userId,
    userEmail: transaction.userEmail,
    type: transaction.type,
    amountCents: transaction.amountCents,
    balanceAfterCents: transaction.balanceAfterCents,
    status: transaction.status,
    notificationStatus: transaction.notificationStatus,
    orderId: transaction.orderId,
    topupId: transaction.topupId,
    reason: transaction.reason,
    createdAt: transaction.createdAt,
    notifiedAt: transaction.notifiedAt,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function processCreditNotifications(): Promise<void> {
  const claimed = await creditStorage.claimPendingNotifications();
  for (const transaction of claimed) {
    try {
      const signedAmount = `${transaction.amountCents >= 0 ? "+" : "-"}$${(Math.abs(transaction.amountCents) / 100).toFixed(2)}`;
      const result = await emailService.sendEmail({
        to: transaction.userEmail,
        subject: `Account credit update: ${signedAmount}`,
        html: `<div style="font-family:Arial,sans-serif;background:#0a0a0a;color:#fff;padding:32px">
          <h1 style="font-size:22px">Account credit updated</h1>
          <p>Your account credit changed by <strong>${signedAmount}</strong>.</p>
          <p>New balance: <strong>$${(transaction.balanceAfterCents / 100).toFixed(2)}</strong></p>
          <p>Type: ${escapeHtml(transaction.type.replaceAll("_", " "))}</p>
          ${transaction.reason ? `<p>Reason: ${escapeHtml(transaction.reason)}</p>` : ""}
          ${transaction.orderId ? `<p>Order: ${escapeHtml(transaction.orderId)}</p>` : ""}
        </div>`,
        messageId: `<credit-${createHash("sha256").update(transaction.id).digest("hex").slice(0, 32)}@account-credit.local>`,
      });
      if (!transaction.notificationLeaseId) {
        throw new Error("Credit notification claim has no ownership token");
      }
      if (result.success) {
        await creditStorage.completeNotification(transaction.id, transaction.notificationLeaseId);
      } else {
        await creditStorage.failNotification(
          transaction.id,
          transaction.notificationLeaseId,
          result.error || "Email delivery failed",
        );
      }
    } catch (error: any) {
      if (transaction.notificationLeaseId) {
        await creditStorage.failNotification(
          transaction.id,
          transaction.notificationLeaseId,
          error?.message || "Email delivery failed",
        );
      }
    }
  }
}

async function processCreditTelegramNotifications(): Promise<void> {
  let botToken: string;
  let channelId: string;
  try {
    const encryptedToken = await storage.getSetting("telegram_bot_token");
    const storedChannelId = await storage.getSetting("telegram_channel_id");
    if (!encryptedToken || !storedChannelId) {
      await creditStorage.recordPendingTelegramDeliveryError("Telegram bot token or channel ID is not configured");
      return;
    }
    botToken = decryptToken(encryptedToken);
    channelId = storedChannelId;
    if (!botToken) {
      await creditStorage.recordPendingTelegramDeliveryError("Telegram bot token could not be decrypted");
      return;
    }
  } catch (error) {
    console.error("Could not load Telegram settings for credit notifications:", error);
    try {
      await creditStorage.recordPendingTelegramDeliveryError("Unable to load Telegram configuration; check the stored token and encryption key");
    } catch (recordError) {
      console.error("Could not record the Telegram configuration error:", recordError);
    }
    return;
  }

  const claimed = await creditStorage.claimPendingTelegramEvents();
  for (const event of claimed) {
    if (!event.deliveryLeaseId) continue;
    try {
      const result = await sendCreditTopupNotification(botToken, channelId, event);
      if (result.success) {
        await creditStorage.completeTelegramEvent(event.id, event.deliveryLeaseId);
      } else {
        await creditStorage.failTelegramEvent(event.id, event.deliveryLeaseId, result.message);
      }
    } catch (error: any) {
      await creditStorage.failTelegramEvent(
        event.id,
        event.deliveryLeaseId,
        error?.message || "Telegram delivery failed",
      );
    }
  }
}

async function fulfillCompletedOrder(orderId: string): Promise<Order | undefined> {
  if (processingOrders.has(orderId)) {
    return storage.getOrderByOrderId(orderId);
  }

  processingOrders.add(orderId);
  try {
    let order = await storage.getOrderByOrderId(orderId);
    if (!order) return order;
    if (order.status === "completed") { await clearAutomaticBlocksForOrder(order); return order; }

    const orderItems = await storage.getOrderItemsByOrderId(orderId);
    const providerItems = orderItems.filter(item => item.providerPackageCode);
    if (providerItems.length > 0) {
      if (providerItems.length !== orderItems.length) {
        throw new Error("Managed-provider and local products cannot be fulfilled in one order");
      }
      const resolvedKinds = new Set<string>();
      for (const item of providerItems) {
        const product = await storage.getProduct(item.productId);
        resolvedKinds.add(String(product?.fulfillmentProvider || "unknown"));
      }
      if (resolvedKinds.size > 1) throw new Error("Products from different access providers must be purchased separately");
      const deliveries: string[] = [];
      let touchedMirai = false;
      let touchedVietcod = false;
      try {
       for (const item of providerItems) {
        if (item.fulfilledStock) {
          deliveries.push(item.fulfilledStock);
          continue;
        }
        const product = await storage.getProduct(item.productId);
        if (!product?.providerPackageCode) throw new Error(`Provider package is missing for ${item.productName}`);
        const externalOrderId = item.providerExternalOrderId || `${order.orderId}-${item.id}`;
        const idempotencyKey = item.providerIdempotencyKey || (product.fulfillmentProvider === "vietcod" ? newVietcodIdempotencyKey(externalOrderId) : newProviderIdempotencyKey());
        if (!item.providerExternalOrderId || !item.providerIdempotencyKey) {
          await storage.updateOrderItem(item.id, { providerExternalOrderId: externalOrderId, providerIdempotencyKey: idempotencyKey });
        }
        if (product.fulfillmentProvider === "vietcod") {
          touchedVietcod = true;
          if (item.quantity !== 1) throw new Error("VietCod packages can only be fulfilled one key at a time");
          const result = item.providerOrderNo
            ? await getVietcodOrder(item.providerOrderNo)
            : await purchaseVietcodPackage({ externalOrderId, idempotencyKey, packageCode: product.providerPackageCode, quantity: item.quantity });
          if (result.orderNo && result.orderNo !== item.providerOrderNo) {
            await storage.updateOrderItem(item.id, { providerOrderNo: result.orderNo });
          }
          if (result.isSandbox) throw new Error("Provider returned a sandbox order; live fulfillment was refused");
          if (!result.credentials?.apiKey) {
            throw new Error(`Your order is awaiting its API key (status: ${result.status || "unknown"})`);
          }
          if (!isVietcodOrderDeliverable(result)) {
            throw new Error(`Your order is not ready for key delivery (status: ${result.status || "unknown"})`);
          }
          const [productId, packageId] = (product.providerPackageCode || "").split("::", 2);
          const setup = deriveVietcodSetupProfile({
            productId: result.setup?.productId || productId,
            packageId: result.setup?.packageId || packageId,
            productName: result.setup?.productName || product.name,
            models: result.credentials.models.length ? result.credentials.models : result.setup?.models,
            endpoint: result.credentials.endpoint || result.setup?.endpoint,
          });
          const delivery = vietcodDeliveryText(result.credentials.apiKey);
          await storage.updateOrderItem(item.id, {
            fulfilledStock: delivery,
            fulfillmentStatus: "claimed",
            providerOrderNo: result.orderNo || item.providerOrderNo || null,
            providerApiKey: encryptToken(result.credentials.apiKey),
            providerApiKeyHash: vietcodKeyHash(result.credentials.apiKey),
            providerModels: JSON.stringify(setup),
          });
          try {
            await addVietcodActivity("issued", result.credentials.apiKey, {
              actorEmail: order.email ?? undefined,
              actorUserId: order.userId ?? undefined,
              guest: !order.userId,
            });
          } catch { console.error("VietCod fulfillment succeeded; activity log could not be updated."); }
          deliveries.push(delivery);
        } else {
          touchedMirai = true;
          const result = await purchaseMiraiPackage({ externalOrderId, idempotencyKey, packageCode: product.providerPackageCode, quantity: item.quantity });
          if (result.status !== "fulfilled") throw new Error("Mirai order was not fulfilled");
          const itemCodes = miraiCodes(result);
          if (itemCodes.length !== item.quantity) throw new Error("Mirai returned an unexpected number of redeem codes");
          await storage.updateOrderItem(item.id, { fulfilledStock: itemCodes.join("\n"), fulfillmentStatus: "claimed" });
          deliveries.push(...itemCodes);
        }
       }
       if (touchedMirai) try { await syncMiraiProducts(); } catch (refreshError) { console.error("Mirai balance refresh failed:", refreshError); }
       if (touchedVietcod) try { await syncVietcodProducts(); } catch (refreshError) { console.error("VietCod catalog refresh failed:", refreshError); }
      } catch (error: any) {
        const previousStatus = order.status;
        const message = String(error?.message || "Provider fulfillment failed").slice(0, 1000);
        const waitingForProviderKey = message.startsWith("Your order is awaiting its API key");
        const failed = await storage.updateOrder(order.id, {
          status: waitingForProviderKey ? "fulfilling" : "fulfillment_failed",
          deliveryStatus: "pending",
          deliveryLastError: message,
        });
        if (failed) {
          broadcastOrderUpdate("order_updated", failed);
          // Alert once per transition instead of on every poll retry.
          if (failed.status !== previousStatus) notifyTelegramOrder(failed, true);
        }
        console.error(`Provider fulfillment paused for ${orderId}:`, message);
        return failed || order;
      }
      if (!order.sentStock) {
        // Provider fulfillment may be resumed after payment has already moved
        // the order into `fulfilling`. Use the row-aware update here so the
        // saved provider key is copied into the order before delivery.
        order = await storage.updateOrder(order.id, {
          status: "fulfilling",
          sentStock: deliveries.join("\n\n"),
          deliveryStatus: "pending",
          deliveryAttempts: 0,
        }) || order;
      }
    }

    let productIds: string[] = [];
    if (!order.sentStock && providerItems.length === 0) {
      try {
        const claim = await storage.claimOrderStock(orderId);
        if (!claim) return undefined;
        order = claim.order;
        productIds = claim.productIds;
      } catch (error) {
        if (!(error instanceof InsufficientStockError)) throw error;
        const previousStatus = order.status;
        const failedOrder = await storage.updateOrderByOrderId(orderId, {
          status: "fulfillment_failed",
        });
        if (failedOrder) {
          broadcastOrderUpdate("order_updated", failedOrder);
          if (failedOrder.status !== previousStatus) notifyTelegramOrder(failedOrder, true);
        }
        console.error(`Fulfillment paused for ${orderId}: ${error.message}`);
        return failedOrder;
      }
    }

    for (const productId of productIds) {
      const updatedProduct = await storage.getProduct(productId);
      if (updatedProduct) broadcastProductUpdate("product_updated", updatedProduct);
    }

    const deliveryEmail = order.email;
    const deliveryStock = order.sentStock;
    let deliveryLeaseId: string | undefined;
    if (deliveryStock && deliveryEmail) {
      const deliveryClaim = await storage.claimOrderDelivery(orderId);
      if (!deliveryClaim) {
        return storage.getOrderByOrderId(orderId);
      }
      order = deliveryClaim;
      if (!order.deliveryLeaseId) {
        throw new Error(`Delivery lease ${orderId} has no ownership token`);
      }
      deliveryLeaseId = order.deliveryLeaseId;
      const emailResult = await emailService.sendOrderEmail({
        to: deliveryEmail,
        orderId: order.orderId,
        productName: order.productName || "Order",
        totalAmount: order.totalAmount,
        stockItem: deliveryStock,
      });
      if (!emailResult.success) {
        const previousStatus = order.status;
        const failedOrder = await storage.failOrderDelivery(
          orderId,
          deliveryLeaseId,
          emailResult.error || "Delivery email failed",
        );
        if (failedOrder) {
          broadcastOrderUpdate("order_updated", failedOrder);
          if (failedOrder.status !== previousStatus) notifyTelegramOrder(failedOrder, true);
        }
        console.error(`Delivery email pending for ${orderId}: ${emailResult.error || "Unknown email error"}`);
        return storage.getOrderByOrderId(orderId);
      }
    }

    const updatedOrder = deliveryLeaseId
      ? await storage.completeOrderDelivery(orderId, deliveryLeaseId)
      : await storage.completeOrderWithoutDelivery(orderId);
    if (updatedOrder) {
      await clearAutomaticBlocksForOrder(updatedOrder);
      broadcastOrderUpdate("order_updated", updatedOrder);
      notifyTelegramOrder(updatedOrder, true);
    }
    return updatedOrder;
  } finally {
    processingOrders.delete(orderId);
  }
}

const orderGatewayStatusMap: Record<string, string> = {
  waiting: "pending",
  confirming: "confirming",
  confirmed: "confirming",
  sending: "confirming",
  // Keep this distinct from an unpaid/waiting order so customers and admins
  // can see that NOWPayments received only part of the required amount.
  partially_paid: "partially_paid",
  finished: "completed",
  failed: "failed",
  refunded: "refunded",
  expired: "expired",
};

async function applyOrderGatewayStatus(order: Order, payment: { payment_status: string; payment_id?: unknown; order_id?: unknown; price_amount?: unknown; price_currency?: unknown }): Promise<Order> {
  // A callback can arrive while payment creation is still being attached. Polling
  // will reconcile it later; never deliver against an unbound payment ID.
  if (!order.paymentId) return order;
  if (String(payment.payment_id) !== order.paymentId || payment.order_id !== order.orderId) {
    throw new Error("Payment does not match this order");
  }
  const gatewayStatus = payment.payment_status;
  if (gatewayStatus === "finished" && (
    typeof payment.price_amount !== "number" || !Number.isFinite(payment.price_amount) ||
    Math.round(payment.price_amount * 100) !== Math.round(order.totalAmount * 100) ||
    String(payment.price_currency).toLowerCase() !== "usd"
  )) throw new Error("Payment amount does not match this order");
  const nextStatus = orderGatewayStatusMap[gatewayStatus] || order.status;
  if (nextStatus === order.status) return order;

  if (nextStatus === "completed") {
    if (order.status === "refunded") return order;
    return await fulfillCompletedOrder(order.orderId)
      || await storage.getOrderByOrderId(order.orderId)
      || order;
  }

  // Once fulfillment owns the order, delayed or out-of-order payment updates
  // must not overwrite a sending lease or strand already-claimed credentials.
  if (!["creating", "pending", "partially_paid", "confirming"].includes(order.status)) {
    return order;
  }

  const updatedOrder = await storage.updateOrderByOrderId(order.orderId, { status: nextStatus });
  if (!updatedOrder) {
    return await storage.getOrderByOrderId(order.orderId) || order;
  }
  if (["confirming", "completed", "fulfilling", "fulfillment_failed"].includes(nextStatus)) {
    await clearAutomaticBlocksForOrder(updatedOrder);
  }
  broadcastOrderUpdate("order_updated", updatedOrder);
  notifyTelegramOrder(updatedOrder, true);
  return updatedOrder;
}

// Background polling interval for pending orders (auto-update from NOWPayments)
let orderPollingInterval: NodeJS.Timeout | null = null;
let miraiSyncInterval: NodeJS.Timeout | null = null;
let vietcodSyncInterval: NodeJS.Timeout | null = null;
let marketingCampaignInterval: NodeJS.Timeout | null = null;

async function pollPendingOrders() {
  try {
    await processCreditNotifications();
    await processCreditTelegramNotifications();
    const allOrders = await storage.getAllOrders();
    const fulfillmentRetries = allOrders.filter(order =>
      (order.status === "fulfilling" || order.status === "fulfillment_failed") &&
      order.deliveryStatus !== "exhausted"
    );
    for (const order of fulfillmentRetries) {
      try {
        await fulfillCompletedOrder(order.orderId);
      } catch (error) {
        console.error(`Fulfillment retry failed for ${order.orderId}:`, error);
      }
    }

    if (!nowPaymentsService.isConfigured()) {
      return;
    }

    const pendingTopups = await creditStorage.getPendingTopups();
    for (const topup of pendingTopups) {
      try {
        const status = await nowPaymentsService.getPaymentStatus(topup.paymentId!);
        const result = await reconcileTopup(topup.id, {
          paymentId: status.payment_id.toString(),
          status: status.payment_status,
          priceAmount: status.price_amount,
          priceCurrency: status.price_currency,
          payCurrency: status.pay_currency,
        });
        if (result.transaction) {
          broadcastCreditUpdate(result.transaction);
        }
      } catch (error) {
        console.error(`Credit top-up polling failed for ${topup.id}:`, error);
      }
    }
    await processCreditTelegramNotifications();

    const pendingOrders = allOrders.filter(o => 
      (o.status === 'pending' || o.status === 'partially_paid' || o.status === 'confirming') && o.paymentId
    );

    for (const order of pendingOrders) {
      try {
        const status = await nowPaymentsService.getPaymentStatus(order.paymentId!);
        
        const updatedOrder = await applyOrderGatewayStatus(order, status);
        if (updatedOrder.status !== order.status || updatedOrder.deliveryStatus !== order.deliveryStatus) {
          broadcastPaymentStatus(order.paymentId!, { ...status, order: updatedOrder });
        }
      } catch (err) {
        // Silently fail for individual orders, continue with others
      }
    }
  } catch (error) {
    console.error("Error in order polling:", error);
  }
}

async function getMiraiUsdRate() {
  const configured = Number(await storage.getSetting("mirai_vnd_per_usd"));
  return Number.isFinite(configured) && configured >= 1000 && configured <= 100000 ? configured : 26000;
}


async function syncMiraiProducts() {
  const [packages, balance, vndPerUsd] = await Promise.all([getMiraiPackages(), getMiraiBalance(), getMiraiUsdRate()]);
  const existing = await storage.getAllProducts();
  const existingByCode = new Map(existing.filter(product => product.fulfillmentProvider === "mirai" && product.providerPackageCode).map(product => [product.providerPackageCode!, product]));
  const imported: any[] = [];
  for (const pkg of packages) {
    const current = existingByCode.get(pkg.code);
    const stock = miraiPackageStock(balance.balance_vnd, pkg);
    const legacyDescription = `${pkg.name}${pkg.models?.length ? `\n\nModels: ${pkg.models.join(", ")}` : ""}`;
    const localizedCategory = providerCategory(pkg.group);
    const product = current
      ? await storage.updateProduct(current.id, {
          ...(current.name === pkg.name ? { name: providerProductName(pkg) } : {}),
          ...(current.description === legacyDescription ? { description: providerDescription(pkg) } : {}),
          ...(current.price === 0.01 ? { price: providerDefaultPrice(pkg, vndPerUsd) } : {}),
          ...(current.category === pkg.group || current.category === "Mirai" ? { category: localizedCategory } : {}),
          stock,
          fulfillmentProvider: "mirai",
          providerPackageCode: pkg.code,
          providerAvailable: stock > 0 ? 1 : 0,
        })
      : await storage.createProduct({
          name: providerProductName(pkg),
          description: providerDescription(pkg),
          price: providerDefaultPrice(pkg, vndPerUsd),
          category: localizedCategory,
          stock,
          imageUrl: null,
          countries: [],
          stockList: null,
          enabled: 0,
          isHot: 0,
          parentId: null,
          fulfillmentProvider: "mirai",
          providerPackageCode: pkg.code,
          providerAvailable: stock > 0 ? 1 : 0,
        });
    if (product) {
      imported.push(product);
      broadcastProductUpdate("product_updated", product);
    }
  }
  for (const product of existing.filter(item => item.fulfillmentProvider === "mirai" && !packages.some(pkg => pkg.code === item.providerPackageCode))) {
    const disabled = await storage.updateProduct(product.id, { stock: 0, providerAvailable: 0 });
    if (disabled) { imported.push(disabled); broadcastProductUpdate("product_updated", disabled); }
  }
  return { balance, products: imported, vndPerUsd };
}

async function getVietcodUsdRate() {
  const configured = Number(await storage.getSetting("vietcod_vnd_per_usd"));
  return Number.isFinite(configured) && configured >= 1000 && configured <= 100000 ? configured : 26000;
}

async function syncVietcodProductsInternal() {
  const [catalog, balance, vndPerUsd] = await Promise.all([getVietcodCatalog(), getVietcodBalance(), getVietcodUsdRate()]);
  const existing = await storage.getAllProducts();
  const existingByCode = new Map(existing.filter(product => product.fulfillmentProvider === "vietcod" && product.providerPackageCode).map(product => [product.providerPackageCode!, product]));
  const imported: any[] = [];
  for (const pkg of catalog.packages) {
    const current = existingByCode.get(pkg.code);
    const stock = vietcodPackageStock(balance.balanceVnd, pkg, vndPerUsd);
    const normalizedDescription = current?.description ? normalizeVietcodDescription(current.description) : undefined;
    const product = current
      ? await storage.updateProduct(current.id, {
          // Once an administrator has reviewed an imported item, never replace
          // their title, description, category, image, price, or enabled flag.
          // Sync only provider-owned availability fields.
          stock,
          ...(normalizedDescription !== undefined && normalizedDescription !== current.description
            ? { description: normalizedDescription }
            : {}),
          fulfillmentProvider: "vietcod",
          providerPackageCode: pkg.code,
          providerAvailable: stock > 0 ? 1 : 0,
        })
      : await storage.createProduct({
          name: vietcodProductName(pkg),
          description: vietcodProductDescription(pkg),
          price: vietcodDefaultPrice(pkg, vndPerUsd),
          category: vietcodCategory(pkg),
          stock,
          imageUrl: null,
          countries: [],
          stockList: null,
          enabled: 0,
          isHot: 0,
          parentId: null,
          fulfillmentProvider: "vietcod",
          providerPackageCode: pkg.code,
          providerAvailable: stock > 0 ? 1 : 0,
        });
    if (product) { imported.push(product); broadcastProductUpdate("product_updated", product); }
  }
  for (const product of existing.filter(item => item.fulfillmentProvider === "vietcod" && !catalog.packages.some(pkg => pkg.code === item.providerPackageCode))) {
    const disabled = await storage.updateProduct(product.id, { stock: 0, providerAvailable: 0 });
    if (disabled) { imported.push(disabled); broadcastProductUpdate("product_updated", disabled); }
  }
  return { balance, products: imported, vndPerUsd };
}

let vietcodSyncInFlight: Promise<Awaited<ReturnType<typeof syncVietcodProductsInternal>>> | null = null;
async function syncVietcodProducts() {
  if (vietcodSyncInFlight) return vietcodSyncInFlight;
  vietcodSyncInFlight = syncVietcodProductsInternal();
  try { return await vietcodSyncInFlight; }
  finally { vietcodSyncInFlight = null; }
}

type MiraiActivityEntry = {
  id: string;
  action: "redeem_new" | "redeem_renew" | "check";
  // These are the only secret values included in normal Admin activity responses.
  code?: string;
  apiKey?: string;
  // Full values are encrypted at rest and never returned from the list endpoint.
  protectedCode?: string;
  protectedApiKey?: string;
  actorEmail?: string;
  actorUserId?: string;
  guest?: boolean;
  createdAt: string;
};

type PublicMiraiActivityEntry = Pick<MiraiActivityEntry, "id" | "action" | "code" | "apiKey" | "actorEmail" | "actorUserId" | "guest" | "createdAt"> & { secretsAvailable: boolean };

type VietcodActivityEntry = {
  id: string;
  action: "issued" | "check";
  apiKey?: string;
  protectedApiKey?: string;
  actorEmail?: string;
  actorUserId?: string;
  guest: boolean;
  createdAt: string;
};

type PublicVietcodActivityEntry = Omit<VietcodActivityEntry, "protectedApiKey"> & { secretsAvailable: boolean };

function parseMiraiActivity(raw?: string): MiraiActivityEntry[] {
  try {
    const entries: unknown = JSON.parse(raw || "[]");
    return Array.isArray(entries) ? entries.slice(0, 200) as MiraiActivityEntry[] : [];
  } catch {
    return [];
  }
}

function toPublicMiraiActivity(entries: MiraiActivityEntry[]): PublicMiraiActivityEntry[] {
  // Deliberately enumerate returned properties: encrypted values must never
  // accidentally reach the browser in a routine activity-list response.
  return entries.map(({ id, action, code, apiKey, protectedCode, protectedApiKey, actorEmail, actorUserId, guest, createdAt }) => ({
    id, action, code, apiKey, actorEmail, actorUserId, guest, createdAt,
    secretsAvailable: Boolean(protectedCode || protectedApiKey),
  }));
}

const miraiRevealAttempts = new Map<string, { count: number; resetAt: number }>();
const MIRAI_REVEAL_MAX_ATTEMPTS = 5;
const MIRAI_REVEAL_WINDOW_MS = 10 * 60 * 1000;

function canAttemptMiraiReveal(userId: string): boolean {
  const now = Date.now();
  const state = miraiRevealAttempts.get(userId);
  if (!state || state.resetAt <= now) return true;
  return state.count < MIRAI_REVEAL_MAX_ATTEMPTS;
}

function recordMiraiRevealFailure(userId: string): void {
  const now = Date.now();
  const existing = miraiRevealAttempts.get(userId);
  if (!existing || existing.resetAt <= now) {
    miraiRevealAttempts.set(userId, { count: 1, resetAt: now + MIRAI_REVEAL_WINDOW_MS });
    return;
  }
  existing.count += 1;
}

function requestIdentity(req: Request) {
  const auth = getRequestSession(req);
  return {
    actorEmail: auth?.session.email,
    actorUserId: auth?.session.userId,
    guest: !auth,
  };
}

async function addMiraiActivity(req: Request, action: MiraiActivityEntry["action"], code: string, apiKey?: string) {
  const previous = parseMiraiActivity(await storage.getSetting("mirai_activity_log"));
  const mask = (value: string) => value.length > 10 ? `${value.slice(0, 5)}****${value.slice(-4)}` : "****";
  const identity = requestIdentity(req);
  previous.unshift({
    id: crypto.randomUUID(),
    action,
    code: mask(code),
    apiKey: apiKey ? mask(apiKey) : undefined,
    // Keep the full values encrypted so a verified Admin can view newly
    // recorded activity later. Older records only have the masked fields.
    protectedCode: encryptToken(code),
    protectedApiKey: apiKey ? encryptToken(apiKey) : undefined,
    ...identity,
    createdAt: new Date().toISOString(),
  });
  await storage.setSetting("mirai_activity_log", JSON.stringify(previous.slice(0, 200)));
}

function parseVietcodActivity(raw?: string): VietcodActivityEntry[] {
  try {
    const entries: unknown = JSON.parse(raw || "[]");
    return Array.isArray(entries) ? entries.slice(0, 200) as VietcodActivityEntry[] : [];
  } catch { return []; }
}

function toPublicVietcodActivity(entries: VietcodActivityEntry[]): PublicVietcodActivityEntry[] {
  return entries.map(({ protectedApiKey, ...entry }) => ({ ...entry, secretsAvailable: Boolean(protectedApiKey) }));
}

async function addVietcodActivity(action: VietcodActivityEntry["action"], apiKey: string, identity: { actorEmail?: string; actorUserId?: string; guest: boolean }) {
  const previous = parseVietcodActivity(await storage.getSetting("vietcod_activity_log"));
  const mask = (value: string) => value.length > 10 ? `${value.slice(0, 5)}****${value.slice(-4)}` : "****";
  previous.unshift({ id: crypto.randomUUID(), action, apiKey: mask(apiKey), protectedApiKey: encryptToken(apiKey), ...identity, createdAt: new Date().toISOString() });
  await storage.setSetting("vietcod_activity_log", JSON.stringify(previous.slice(0, 200)));
}
// Start background order polling (every 30 seconds)
function startOrderPolling() {
  if (orderPollingInterval) {
    clearInterval(orderPollingInterval);
  }
  orderPollingInterval = setInterval(pollPendingOrders, 30000);
  orderPollingInterval.unref();
  if (miraiSyncInterval) clearInterval(miraiSyncInterval);
  miraiSyncInterval = setInterval(async () => {
    try {
      if (await miraiConfigured()) await syncMiraiProducts();
    } catch (error: any) {
      console.error("Automatic Mirai catalog refresh failed:", error?.message || "provider unavailable");
    }
  }, 5 * 60 * 1000);
  miraiSyncInterval.unref();
  if (vietcodSyncInterval) clearInterval(vietcodSyncInterval);
  vietcodSyncInterval = setInterval(async () => {
    try {
      if (await vietcodConfigured()) await syncVietcodProducts();
    } catch (error: any) {
      console.error("Automatic additional catalog refresh failed:", error?.message || "provider unavailable");
    }
  }, 60 * 1000);
  vietcodSyncInterval.unref();
  if (marketingCampaignInterval) clearInterval(marketingCampaignInterval);
  marketingCampaignInterval = setInterval(() => {
    void processMarketingCampaigns().catch(error => console.error("Marketing campaign processing failed:", error));
  }, 15_000);
  marketingCampaignInterval.unref();
  console.log("Started automatic order polling, Mirai catalog refresh, and marketing delivery worker");
}

export function stopOrderPolling() {
  if (orderPollingInterval) {
    clearInterval(orderPollingInterval);
    orderPollingInterval = null;
  }
  if (miraiSyncInterval) {
    clearInterval(miraiSyncInterval);
    miraiSyncInterval = null;
  }
  if (vietcodSyncInterval) {
    clearInterval(vietcodSyncInterval);
    vietcodSyncInterval = null;
  }
  if (marketingCampaignInterval) {
    clearInterval(marketingCampaignInterval);
    marketingCampaignInterval = null;
  }
}

// Broadcast payment status to all subscribers
function broadcastPaymentStatus(paymentId: string, status: any) {
  const subscribers = paymentSubscriptions.get(paymentId);
  if (subscribers) {
    const message = JSON.stringify({ type: "payment_status", paymentId, status: toCustomerPaymentStatus(status) });
    subscribers.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    });
  }
}

// Broadcast order updates to all admin subscribers
function broadcastOrderUpdate(eventType: "order_created" | "order_updated", order: any) {
  const message = JSON.stringify({ type: eventType, order });
  orderSubscribers.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

// Middleware to require admin authentication
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !isSameOriginBrowserRequest(req)) {
    return res.status(403).json({ error: "Admin changes must come from this site" });
  }
  const verifiedUser = (req as Request & { verifiedUser?: { role: string } }).verifiedUser;
  if (!verifiedUser) return res.status(401).json({ error: "Unauthorized" });
  if (verifiedUser.role !== "admin") return res.status(403).json({ error: "Forbidden - Admin access required" });
  next();
}

async function requireVerifiedSecurityAdmin(req: Request, res: Response, next: NextFunction) {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !isSameOriginBrowserRequest(req)) {
    return res.status(403).json({ error: "Admin changes must come from this site" });
  }
  const auth = getRequestSession(req);
  if (!auth) return res.status(401).json({ error: "Unauthorized" });
  try {
    const verified = await validateSessionWithUser(auth.token);
    if (!verified) return res.status(401).json({ error: "Session expired. Please sign in again." });
    if (verified.user.role !== "admin") return res.status(403).json({ error: "Forbidden - Admin access required" });
    (req as Request & { verifiedUser?: typeof verified.user }).verifiedUser = verified.user;
    next();
  } catch {
    return res.status(503).json({ error: "Account verification is temporarily unavailable" });
  }
}

// Broadcast product updates to all subscribers
function broadcastProductUpdate(eventType: "product_created" | "product_updated" | "product_deleted", product: any) {
  // All consumers refetch their authorized API; the public stream carries no inventory.
  const message = JSON.stringify({ type: eventType, product: eventType === ("settings_updated" as string) ? { type: product.type } : { id: product.id } });
  productSubscribers.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

// Broadcast review updates to all subscribers
function broadcastReferralUpdate(referralLinkId?: string) {
  const message = JSON.stringify({ type: "referral_updated", referralLinkId });
  referralSubscribers.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(message);
  });
}

function broadcastReviewUpdate(eventType: "review_created" | "review_updated" | "review_deleted", review: any) {
  const message = JSON.stringify({ type: eventType, review });
  reviewSubscribers.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

// Broadcast theme updates to all connected clients
function broadcastThemeUpdate(theme: { primaryHue: number; primarySaturation: number; primaryLightness: number }) {
  const message = JSON.stringify({ type: "theme_updated", theme });
  themeSubscribers.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

// Invalidate all sessions for a user except the current one and notify via WebSocket
function invalidateUserSessions(userId: string, exceptToken?: string) {
  const userTokens = userSessions.get(userId);
  if (!userTokens) return;

  userTokens.forEach((token) => {
    if (token !== exceptToken) {
      sessions.delete(token);
    }
  });

  // Clear and set only current token
  if (exceptToken) {
    userSessions.set(userId, new Set([exceptToken]));
  } else {
    userSessions.delete(userId);
  }
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  httpServer.once("close", stopOrderPolling);

  app.get("/api/security/status", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const auth = getRequestSession(req);
      const identity = visitorTracking(req, auth?.session.role);
      const securityIdentity = { ip: identity.ipAddress, userId: auth?.session.userId, email: auth?.session.email, role: auth?.session.role };
      const block = await findBlock(securityIdentity);
      if (!block) return res.json({ blocked: false });
      const config = await getSecurityConfig();
      return res.json({ blocked: true, supportTelegram: config.supportTelegram });
    } catch {
      return res.status(503).json({ error: "Security status is temporarily unavailable" });
    }
  });

  app.get("/api/security/settings", requireVerifiedSecurityAdmin, async (_req, res) => {
    try { res.json(await getSecurityConfig()); }
    catch { res.status(503).json({ error: "Security settings are temporarily unavailable" }); }
  });
  app.put("/api/security/settings", requireVerifiedSecurityAdmin, async (req, res) => {
    try {
      const input = z.object({ enabled: z.boolean(), attemptLimit: z.number().int().min(2).max(100), windowMinutes: z.number().int().min(1).max(10080), blockDurationMinutes: z.number().int().min(1).max(525600), supportTelegram: z.string().max(80).transform(value => normalizeSupportTelegram(value)).refine((value): value is string => value !== null, { message: "Enter a Telegram username, @username, or https://t.me/username" }) }).parse(req.body);
      res.json(await updateSecurityDefaults(input));
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 503).json({ error: error instanceof z.ZodError ? error.errors[0]?.message : "Could not update security settings" });
    }
  });
  app.post("/api/security/blocks", requireVerifiedSecurityAdmin, async (req, res) => {
    try {
      const input = z.object({ target: z.enum(["ip", "user"]), value: z.string().trim().min(1).max(320), reason: z.string().max(300).optional(), durationMinutes: z.number().int().min(1).max(525600) }).parse(req.body);
      const auth = getRequestSession(req);
      const block = await addManualBlock({ ...input, createdBy: auth?.session.email || "admin" });
      const updated = await getSecurityConfig();
      res.status(201).json({ block, config: updated });
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 400).json({ error: error instanceof Error ? error.message : "Could not add block" });
    }
  });
  app.delete("/api/security/blocks/:id", requireVerifiedSecurityAdmin, async (req, res) => {
    try { res.json(await removeSecurityBlock(req.params.id)); }
    catch { res.status(503).json({ error: "Could not remove block" }); }
  });

  app.use("/api", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.substring(7) : undefined;
    if (!token || !sessions.has(token)) return next();
    try {
      const verified = await validateSessionWithUser(token);
      if (!verified) return res.status(401).json({ error: "Session expired. Please sign in again." });
      (req as Request & { verifiedUser?: typeof verified.user }).verifiedUser = verified.user;
      next();
    } catch {
      res.status(503).json({ error: "Account verification is temporarily unavailable" });
    }
  });

  app.use("/api", async (req, res, next) => {
    if (["/security/status", "/payments/ipn", "/auth/login", "/auth/session"].includes(req.path)) return next();
    const session = getRequestSession(req)?.session;
    const visitor = visitorTracking(req, session?.role);
    try {
      const block = await findBlock({ ip: visitor.ipAddress, userId: session?.userId, email: session?.email, role: session?.role });
      if (!block) return next();
      return res.status(403).json({ error: "Please try again later." });
    } catch {
      return res.status(503).json({ error: "Access verification is temporarily unavailable" });
    }
  });

  // Apply the API budget after resolving an account so signed-in users have
  // independent limits even when they share a network address.
  app.use("/api", apiLimiter);
  // Customer model traffic has its own high per-key budget.
  app.use(accessGatewayLimiter);

  // Authentication endpoints
  app.post("/api/auth/register", requireSameOriginBrowserMutation, authLimiter, checkBruteForce, async (req, res) => {
    try {
      const attemptedIp = visitorTracking(req).ipAddress;
      if (await findBlock({ ip: attemptedIp })) return res.status(403).json({ error: "Access is temporarily restricted" });
      const validatedData = registerUserSchema.parse(req.body);
      
      // Verify reCAPTCHA
      const isValidRecaptcha = await verifyRecaptcha(validatedData.recaptchaToken);
      if (!isValidRecaptcha) {
        return res.status(400).json({ error: "reCAPTCHA verification failed" });
      }

      // Check if user already exists. We DELIBERATELY return the same
      // success-shaped 200 as a real registration to avoid email enumeration,
      // BUT we never issue a session token for an existing account — the
      // attacker just sees a generic message and cannot tell if the email is
      // in use or not.
      const existingUser = await storage.getUserByEmail(validatedData.email);
      if (existingUser) {
        return res.status(200).json({
          success: true,
          message: "If this email is available, your account has been created. Please log in.",
        });
      }

      // Create user with hashed password and customer-only visitor context.
      const hashedPassword = await hashPassword(validatedData.password);
      const user = await storage.createUser({
        email: validatedData.email,
        password: hashedPassword,
        role: "user",
        ...visitorTracking(req),
        lastSeenAt: new Date().toISOString(),
      });

      // Create session
      const token = generateSessionToken();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      sessions.set(token, { userId: user.id, email: user.email, role: user.role, passwordHash: user.password, expiresAt });

      // Track this session for the user
      const tokens = userSessions.get(user.id) || new Set();
      tokens.add(token);
      userSessions.set(user.id, tokens);

      const safeUser: SafeUser = {
        id: user.id,
        email: user.email,
        role: user.role,
        banned: user.banned,
        creditBalanceCents: user.creditBalanceCents,
        createdAt: user.createdAt,
      };

      res.status(201).json({ user: safeUser, token });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Validation error" });
      }
      console.error("Error registering user:", error);
      res.status(500).json({ error: "Failed to register user" });
    }
  });

  app.post("/api/auth/login", requireSameOriginBrowserMutation, authLimiter, checkBruteForce, async (req, res) => {
    try {
      const validatedData = loginUserSchema.parse(req.body);
      
      // Verify reCAPTCHA
      const isValidRecaptcha = await verifyRecaptcha(validatedData.recaptchaToken);
      if (!isValidRecaptcha) {
        recordFailedLogin(req);
        return res.status(400).json({ error: "reCAPTCHA verification failed" });
      }

      // Find user
      const user = await storage.getUserByEmail(validatedData.email);
      if (!user) {
        recordFailedLogin(req);
        return res.status(401).json({ error: "Invalid email or password" });
      }

      // Verify password
      const isValidPassword = await verifyPassword(validatedData.password, user.password);
      if (!isValidPassword) {
        recordFailedLogin(req);
        return res.status(401).json({ error: "Invalid email or password" });
      }

      // Resolve the account before applying a network block so an administrator
      // can still sign in and remove an accidental IP restriction.
      if (user.role !== "admin" && await findBlock({ ip: visitorTracking(req).ipAddress, userId: user.id, email: user.email.trim().toLowerCase(), role: user.role })) {
        return res.status(403).json({ error: "Access is temporarily restricted" });
      }

      // Check if user is banned
      if (user.banned === 1) {
        return res.status(403).json({ error: "Your account has been suspended" });
      }

      // Transparently upgrade legacy (weak sha256) password hashes to scrypt
      // now that we have the plaintext password in memory and have verified it.
      if (needsRehash(user.password)) {
        try {
          const upgradedPassword = await hashPassword(validatedData.password);
          await storage.updateUser(user.id, { password: upgradedPassword });
          user.password = upgradedPassword;
        } catch (e) {
          console.error("Failed to upgrade password hash:", e);
        }
      }

      // Refresh customer visitor context on login; admins are never tracked.
      if (user.role !== "admin") {
        await storage.updateUser(user.id, { ...visitorTracking(req, user.role), lastSeenAt: new Date().toISOString() });
      }
      recordSuccessfulLogin(req);

      // Invalidate existing sessions for single session enforcement
      invalidateUserSessions(user.id);

      // Create session
      const token = generateSessionToken();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      sessions.set(token, { userId: user.id, email: user.email, role: user.role, passwordHash: user.password, expiresAt });

      // Track this session for the user
      const tokens = userSessions.get(user.id) || new Set();
      tokens.add(token);
      userSessions.set(user.id, tokens);

      const safeUser: SafeUser = {
        id: user.id,
        email: user.email,
        role: user.role,
        banned: user.banned,
        creditBalanceCents: user.creditBalanceCents,
        createdAt: user.createdAt,
      };

      res.json({ user: safeUser, token });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Validation error" });
      }
      console.error("Error logging in:", error);
      res.status(500).json({ error: "Failed to login" });
    }
  });

  app.post("/api/auth/logout", requireSameOriginBrowserMutation, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith("Bearer ")) {
        const token = authHeader.substring(7);
        const session = sessions.get(token);
        if (session) {
          // Remove from userSessions
          const userTokens = userSessions.get(session.userId);
          if (userTokens) {
            userTokens.delete(token);
            if (userTokens.size === 0) {
              userSessions.delete(session.userId);
            }
          }
        }
        sessions.delete(token);
        sessionSubscribers.delete(token);
      }
      res.json({ success: true });
    } catch (error) {
      console.error("Error logging out:", error);
      res.status(500).json({ error: "Failed to logout" });
    }
  });

  app.get("/api/auth/session", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const token = authHeader.substring(7);
      const session = sessions.get(token);

      if (!session || session.expiresAt < new Date()) {
        sessions.delete(token);
        return res.status(401).json({ error: "Session expired" });
      }

      const user = await storage.getUser(session.userId);
      if (!user) {
        sessions.delete(token);
        return res.status(401).json({ error: "User not found" });
      }

      // Check if user is banned
      if (user.banned === 1) {
        sessions.delete(token);
        return res.status(403).json({ error: "Your account has been suspended" });
      }

      const safeUser: SafeUser = {
        id: user.id,
        email: user.email,
        role: user.role,
        banned: user.banned,
        creditBalanceCents: user.creditBalanceCents,
        createdAt: user.createdAt,
      };

      res.json({ user: safeUser });
    } catch (error) {
      console.error("Error fetching session:", error);
      res.status(500).json({ error: "Failed to fetch session" });
    }
  });

  // Change password endpoint
  app.post("/api/auth/change-password", requireSameOriginBrowserMutation, authLimiter, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const token = authHeader.substring(7);
      const session = sessions.get(token);

      if (!session || session.expiresAt < new Date()) {
        return res.status(401).json({ error: "Session expired" });
      }

      const validatedData = changePasswordSchema.parse(req.body);
      
      const user = await storage.getUser(session.userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Verify current password
      const isValidPassword = await verifyPassword(validatedData.currentPassword, user.password);
      if (!isValidPassword) {
        return res.status(400).json({ error: "Current password is incorrect" });
      }

      // Update password
      const hashedPassword = await hashPassword(validatedData.newPassword);
      await storage.updateUser(user.id, { password: hashedPassword });
      // Keep this verified session and revoke every other device/connection.
      session.passwordHash = hashedPassword;
      invalidateUserSessions(user.id, token);

      res.json({ success: true, message: "Password changed successfully" });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Validation error" });
      }
      console.error("Error changing password:", error);
      res.status(500).json({ error: "Failed to change password" });
    }
  });

  // Forgot password - send reset email
  app.post("/api/auth/forgot-password", requireSameOriginBrowserMutation, authLimiter, async (req, res) => {
    try {
      const { email, recaptchaToken } = req.body;

      if (!email) {
        return res.status(400).json({ error: "Email is required" });
      }

      // Verify reCAPTCHA
      const isValidRecaptcha = await verifyRecaptcha(recaptchaToken);
      if (!isValidRecaptcha) {
        return res.status(400).json({ error: "reCAPTCHA verification failed" });
      }

      // Find user
      const user = await storage.getUserByEmail(email);
      
      // Always return success to prevent email enumeration
      if (!user) {
        return res.json({ success: true, message: "If an account exists with this email, you will receive a password reset link." });
      }

      // Generate reset token - create both raw token for email and hashed token for storage
      const crypto = await import("crypto");
      const rawToken = crypto.randomBytes(32).toString("hex");
      const hashedToken = crypto.createHash("sha256").update(rawToken).digest("hex");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1 hour

      // Save hashed token (never store raw token in database)
      await storage.createPasswordResetToken({
        userId: user.id,
        token: hashedToken,
        expiresAt,
      });

      // Get the base URL for the reset link from trusted server config ONLY.
      // NEVER use request headers (Host / X-Forwarded-*) — they are attacker
      // controlled and enable host-header password-reset poisoning.
      const trustedBaseUrl =
        process.env.APP_BASE_URL ||
        (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : "") ||
        (process.env.REPLIT_DOMAINS ? `https://${process.env.REPLIT_DOMAINS.split(",")[0]}` : "") ||
        "http://localhost:5000";
      const resetLink = `${trustedBaseUrl.replace(/\/+$/, "")}/reset-password?token=${rawToken}`;

      // Get the forgot password email template with dynamic theme colors
      const themeColors = await getThemeColors();
      const templateSubject = await storage.getSetting("forgot_password_template_subject") || "Reset Your Password";
      const templateContent = await storage.getSetting("forgot_password_template_content") || getDefaultForgotPasswordTemplate(themeColors.hex, themeColors.rgba02, themeColors.rgba01, themeColors.rgba04);
      const shopName = await storage.getSetting("shop_name") || "";

      // Replace template variables
      const emailSubject = templateSubject.replace(/{{resetLink}}/g, resetLink).replace(/{{shopName}}/g, shopName);
      const emailHtml = templateContent.replace(/{{resetLink}}/g, resetLink).replace(/{{shopName}}/g, shopName);

      // Send email
      await emailService.sendEmail({
        to: email,
        subject: emailSubject,
        html: emailHtml,
      });

      res.json({ success: true, message: "If an account exists with this email, you will receive a password reset link." });
    } catch (error) {
      console.error("Error sending forgot password email:", error);
      res.status(500).json({ error: "Failed to send reset email" });
    }
  });

  // Verify reset token
  app.get("/api/auth/verify-reset-token", async (req, res) => {
    try {
      const rawToken = req.query.token as string;

      if (!rawToken) {
        return res.json({ valid: false, error: "Token is required" });
      }

      // Hash the incoming token to match against stored hash
      const crypto = await import("crypto");
      const hashedToken = crypto.createHash("sha256").update(rawToken).digest("hex");

      const resetToken = await storage.getPasswordResetToken(hashedToken);

      if (!resetToken) {
        return res.json({ valid: false, error: "Invalid reset token" });
      }

      if (resetToken.used === 1) {
        return res.json({ valid: false, error: "This reset link has already been used" });
      }

      if (new Date(resetToken.expiresAt) < new Date()) {
        return res.json({ valid: false, error: "This reset link has expired" });
      }

      res.json({ valid: true });
    } catch (error) {
      console.error("Error verifying reset token:", error);
      res.json({ valid: false, error: "Failed to verify token" });
    }
  });

  // Reset password with token
  app.post("/api/auth/reset-password", requireSameOriginBrowserMutation, authLimiter, async (req, res) => {
    try {
      const { token: rawToken, newPassword } = req.body;

      if (typeof rawToken !== "string" || !/^[a-f0-9]{64}$/.test(rawToken) || typeof newPassword !== "string") {
        return res.status(400).json({ error: "Token and new password are required" });
      }

      if (newPassword.length < 6 || Buffer.byteLength(newPassword, "utf8") > 256) {
        return res.status(400).json({ error: "Password must be at least 6 characters" });
      }

      // Hash the incoming token to match against stored hash
      const crypto = await import("crypto");
      const hashedToken = crypto.createHash("sha256").update(rawToken).digest("hex");

      const resetToken = await storage.getPasswordResetToken(hashedToken);

      if (!resetToken) {
        return res.status(400).json({ error: "Invalid reset token" });
      }

      if (resetToken.used === 1) {
        return res.status(400).json({ error: "This reset link has already been used" });
      }

      if (new Date(resetToken.expiresAt) < new Date()) {
        return res.status(400).json({ error: "This reset link has expired" });
      }

      // Get user
      const user = await storage.getUser(resetToken.userId);
      if (!user) {
        return res.status(400).json({ error: "User not found" });
      }

      // Update password
      const hashedPassword = await hashPassword(newPassword);
      await storage.updateUser(user.id, { password: hashedPassword });

      // Mark token as used (use hashed token for database lookup)
      await storage.markPasswordResetTokenUsed(hashedToken);

      // Invalidate all user sessions
      invalidateUserSessions(user.id);

      res.json({ success: true, message: "Password reset successfully" });
    } catch (error) {
      console.error("Error resetting password:", error);
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  // Forgot password template settings
  app.get("/api/settings/forgot-password-template", requireAdmin, async (req, res) => {
    try {
      const subject = await storage.getSetting("forgot_password_template_subject");
      const htmlContent = await storage.getSetting("forgot_password_template_content");
      const themeColors = await getThemeColors();

      if (!subject && !htmlContent) {
        return res.json({
          subject: "Reset Your Password",
          htmlContent: getDefaultForgotPasswordTemplate(themeColors.hex, themeColors.rgba02, themeColors.rgba01, themeColors.rgba04),
        });
      }

      res.json({
        subject: subject || "Reset Your Password",
        htmlContent: htmlContent || getDefaultForgotPasswordTemplate(themeColors.hex, themeColors.rgba02, themeColors.rgba01, themeColors.rgba04),
      });
    } catch (error) {
      console.error("Error fetching forgot password template:", error);
      res.status(500).json({ error: "Failed to fetch template" });
    }
  });

  app.post("/api/settings/forgot-password-template", requireAdmin, async (req, res) => {
    try {
      const { subject, htmlContent } = req.body;

      if (subject) {
        await storage.setSetting("forgot_password_template_subject", subject);
      }
      if (htmlContent) {
        await storage.setSetting("forgot_password_template_content", htmlContent);
      }

      res.json({ success: true });
    } catch (error) {
      console.error("Error saving forgot password template:", error);
      res.status(500).json({ error: "Failed to save template" });
    }
  });

  // Account history belongs to the authenticated user ID, not an unverified email.
  app.get("/api/auth/orders", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const token = authHeader.substring(7);
      const session = sessions.get(token);

      if (!session || session.expiresAt < new Date()) {
        return res.status(401).json({ error: "Session expired" });
      }

      const orders = await storage.getOrdersByUserId(session.userId);
      const ordersWithItems = await Promise.all(orders.map(async order =>
        toCustomerOrder(order, await storage.getOrderItemsByOrderId(order.orderId)),
      ));
      res.json(ordersWithItems);
    } catch (error) {
      console.error("Error fetching user orders:", error);
      res.status(500).json({ error: "Failed to fetch orders" });
    }
  });

  // Products endpoints
  app.get("/api/products", async (req, res) => {
    try {
      const allProducts = await storage.getAllProducts();
      const isAdmin = req.query.admin === "true";
      if (isAdmin) {
        const auth = getRequestSession(req);
        if (!auth) return res.status(401).json({ error: "Not authenticated" });
        if (auth.session.role !== "admin") return res.status(403).json({ error: "Forbidden" });
      }
      const products = isAdmin ? allProducts : allProducts.filter(isStorefrontProduct);

      const productsWithVariants = products.map(p => {
        const variants = products.filter(v => v.parentId === p.id).sort(naturalProductCompare);
        return { ...p, variants: variants.length > 0 ? variants : undefined };
      }).sort(naturalProductCompare);

      if (isAdmin) {
        res.json(productsWithVariants.map(toAdminProduct));
      } else {
        const storefront = productsWithVariants.filter(p => !p.parentId).map(toPublicProduct);
        res.json(storefront);
      }
    } catch (error) {
      console.error("Error fetching products:", error);
      res.status(500).json({ error: "Failed to fetch products" });
    }
  });

  app.get("/api/products/:id", async (req, res) => {
    try {
      const product = await storage.getProduct(req.params.id);
      if (!product || !isStorefrontProduct(product)) {
        return res.status(404).json({ error: "Product not found" });
      }
      res.json(toPublicProduct(product));
    } catch (error) {
      console.error("Error fetching product:", error);
      res.status(500).json({ error: "Failed to fetch product" });
    }
  });

  app.post("/api/products", requireAdmin, async (req, res) => {
    try {
      const validatedData = fromAdminProductInput(insertProductSchema.parse(req.body));
      const product = await storage.createProduct(validatedData);
      broadcastProductUpdate("product_created", product);
      res.status(201).json(toAdminProduct(product));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      console.error("Error creating product:", error);
      res.status(500).json({ error: "Failed to create product" });
    }
  });

  app.patch("/api/products/:id", requireAdmin, async (req, res) => {
    try {
      const validatedData = fromAdminProductInput(insertProductSchema.partial().parse(req.body));
      if (Object.prototype.hasOwnProperty.call(validatedData, "variantGroupTitle") && !validatedData.variantGroupTitle?.trim()) {
        const allProducts = await storage.getAllProducts();
        if (allProducts.some(candidate => candidate.parentId === req.params.id)) {
          return res.status(400).json({ error: "A separate title is required while this product has linked variants" });
        }
      }
      const product = await storage.updateProduct(req.params.id, validatedData);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }
      broadcastProductUpdate("product_updated", product);
      res.json(toAdminProduct(product));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      console.error("Error updating product:", error);
      res.status(500).json({ error: "Failed to update product" });
    }
  });

  app.delete("/api/products/:id", requireAdmin, async (req, res) => {
    try {
      console.log(`Deleting product with ID: ${req.params.id}`);
      const product = await storage.getProduct(req.params.id);
      if (!product) {
        console.log(`Product not found: ${req.params.id}`);
        return res.status(404).json({ error: "Product not found" });
      }
      console.log(`Found product to delete: ${product.name}`);
      const deleted = await storage.deleteProduct(req.params.id);
      if (!deleted) {
        console.log(`Failed to delete product: ${req.params.id}`);
        return res.status(404).json({ error: "Product not found" });
      }
      console.log(`Successfully deleted product: ${product.name} (${req.params.id})`);
      broadcastProductUpdate("product_deleted", product);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting product:", error);
      res.status(500).json({ error: "Failed to delete product" });
    }
  });

  app.post("/api/products/:id/variants", requireAdmin, async (req, res) => {
    try {
      const parentId = req.params.id;
      const { childIds } = req.body as { childIds: string[] };
      if (!childIds || !Array.isArray(childIds) || childIds.length === 0) {
        return res.status(400).json({ error: "childIds array is required" });
      }
      const parent = await storage.getProduct(parentId);
      if (!parent) {
        return res.status(404).json({ error: "Parent product not found" });
      }
      if (parent.parentId) {
        return res.status(400).json({ error: "Cannot add variants to a product that is itself a variant" });
      }
      if (!parent.variantGroupTitle?.trim()) {
        return res.status(400).json({ error: "Save a separate variant group title before linking variants" });
      }
      for (const childId of childIds) {
        if (childId === parentId) {
          return res.status(400).json({ error: "Product cannot be a variant of itself" });
        }
        const child = await storage.getProduct(childId);
        if (!child) {
          return res.status(404).json({ error: `Child product ${childId} not found` });
        }
        if (child.parentId) {
          return res.status(400).json({ error: `Product "${child.name}" is already a variant of another product` });
        }
        const allProducts = await storage.getAllProducts();
        const hasChildren = allProducts.some(p => p.parentId === childId);
        if (hasChildren) {
          return res.status(400).json({ error: `Product "${child.name}" already has its own variants` });
        }
        await storage.updateProduct(childId, { parentId });
      }
      broadcastProductUpdate("product_updated", parent);
      res.json({ success: true });
    } catch (error) {
      console.error("Error setting variants:", error);
      res.status(500).json({ error: "Failed to set variants" });
    }
  });

  app.delete("/api/products/:id/variants/:childId", requireAdmin, async (req, res) => {
    try {
      const { childId } = req.params;
      await storage.updateProduct(childId, { parentId: null });
      broadcastProductUpdate("product_updated", { id: childId });
      res.json({ success: true });
    } catch (error) {
      console.error("Error removing variant:", error);
      res.status(500).json({ error: "Failed to remove variant" });
    }
  });

  // Reviews endpoints (public)
  app.get("/api/reviews", async (req, res) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 24;
      const result = await storage.getReviewsPaginated(page, limit);
      res.json(result);
    } catch (error) {
      console.error("Error fetching reviews:", error);
      res.status(500).json({ error: "Failed to fetch reviews" });
    }
  });

  app.post("/api/reviews/verify-order", async (req, res) => {
    try {
      const { orderId } = req.body;
      if (!orderId) {
        return res.status(400).json({ error: "Please enter your Order ID" });
      }

      const order = await storage.getOrderByOrderId(orderId.trim());
      if (!order) {
        return res.status(404).json({ error: "Order not found. Please check your Order ID." });
      }

      if (order.status !== "completed") {
        return res.status(400).json({ error: "This order hasn't been completed yet" });
      }

      if (!order.sentStock) {
        return res.status(400).json({ error: "This order hasn't been delivered yet" });
      }

      const existingReview = await storage.getReviewByOrderId(orderId.trim());
      if (existingReview) {
        return res.status(400).json({ error: "A review has already been submitted for this order" });
      }

      res.json({ verified: true, productName: order.productName || "Product" });
    } catch (error) {
      console.error("Error verifying order for review:", error);
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  });

  app.post("/api/reviews", async (req, res) => {
    try {
      const { orderId, rating, comment } = req.body;

      if (!orderId || !rating || !comment) {
        return res.status(400).json({ error: "Order ID, rating, and comment are required" });
      }

      if (rating < 1 || rating > 5) {
        return res.status(400).json({ error: "Rating must be between 1 and 5" });
      }

      if (comment.length < 3 || comment.length > 500) {
        return res.status(400).json({ error: "Review must be between 3 and 500 characters" });
      }

      const order = await storage.getOrderByOrderId(orderId);
      if (!order) {
        return res.status(404).json({ error: "Order not found. Please check your Order ID." });
      }

      if (order.status !== "completed") {
        return res.status(400).json({ error: "Order has not been completed yet. You can leave a review after your order is fulfilled." });
      }

      if (!order.sentStock) {
        return res.status(400).json({ error: "Order has not been delivered yet. Please wait for your delivery." });
      }

      const existingReview = await storage.getReviewByOrderId(orderId);
      if (existingReview) {
        return res.status(400).json({ error: "A review has already been submitted for this order." });
      }

      const review = await storage.createReview({
        orderId,
        customerName: order.email ? order.email.split("@")[0] : "Customer",
        rating,
        comment,
        verified: 1,
        platform: "",
      });

      broadcastReviewUpdate("review_created", review);
      res.status(201).json(review);
    } catch (error) {
      console.error("Error submitting review:", error);
      res.status(500).json({ error: "Failed to submit review" });
    }
  });

  // Admin Reviews endpoints
  app.post("/api/admin/reviews", requireAdmin, async (req, res) => {
    try {
      const reviewData = req.body;
      const review = await storage.createReview(reviewData);
      broadcastReviewUpdate("review_created", review);
      res.status(201).json(review);
    } catch (error) {
      console.error("Error creating review:", error);
      res.status(500).json({ error: "Failed to create review" });
    }
  });

  app.patch("/api/admin/reviews/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const reviewData = req.body;
      const review = await storage.updateReview(id, reviewData);
      if (!review) {
        return res.status(404).json({ error: "Review not found" });
      }
      broadcastReviewUpdate("review_updated", review);
      res.json(review);
    } catch (error) {
      console.error("Error updating review:", error);
      res.status(500).json({ error: "Failed to update review" });
    }
  });

  app.delete("/api/admin/reviews/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.deleteReview(id);
      broadcastReviewUpdate("review_deleted", { id });
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting review:", error);
      res.status(500).json({ error: "Failed to delete review" });
    }
  });

  // Orders endpoints
  app.get("/api/orders", requireAdmin, async (req, res) => {
    try {
      const orders = await storage.getAllOrders();
      res.json(orders);
    } catch (error) {
      console.error("Error fetching orders:", error);
      res.status(500).json({ error: "Failed to fetch orders" });
    }
  });

  app.post("/api/admin/orders/:orderId/retry-delivery", requireAdmin, async (req, res) => {
    const auth = getRequestSession(req);
    if (!auth) {
      return res.status(401).json({ error: "Session expired" });
    }

    try {
      const order = await storage.retryExhaustedOrderDelivery(req.params.orderId, {
        userId: auth.session.userId,
        email: auth.session.email,
      });
      if (!order) {
        return res.status(409).json({
          error: "Delivery is no longer eligible for a manual retry",
        });
      }

      broadcastOrderUpdate("order_updated", order);
      void fulfillCompletedOrder(order.orderId).catch(error =>
        console.error(`Manual delivery retry failed for ${order.orderId}:`, error),
      );
      res.json({ order, retryStarted: true });
    } catch (error) {
      console.error("Error retrying exhausted order delivery:", error);
      res.status(500).json({ error: "Failed to retry order delivery" });
    }
  });

  // Get unique users from orders (for admin)
  app.get("/api/admin/users", requireAdmin, async (req, res) => {
    try {
      const orders = await storage.getAllOrders();
      const isAdministrator = adminTrackingPredicate(await storage.getAllUsers());
      const usersMap = new Map<string, { email: string; orderCount: number; totalSpent: number; lastOrder: string; ipAddress: string | null; country: string | null }>();
      
      orders.forEach(order => {
        if (!order.email) return;
        const existing = usersMap.get(order.email);
        if (existing) {
          existing.orderCount++;
          existing.totalSpent += order.totalAmount;
          if (new Date(order.createdAt) > new Date(existing.lastOrder)) {
            existing.lastOrder = order.createdAt;
            const tracking = sanitizeTracking({ ipAddress: order.ipAddress, country: order.country }, isAdministrator(order));
            existing.ipAddress = tracking.ipAddress;
            existing.country = tracking.country;
          }
        } else {
          usersMap.set(order.email, {
            email: order.email,
            orderCount: 1,
            totalSpent: order.totalAmount,
            lastOrder: order.createdAt,
            ...sanitizeTracking({ ipAddress: order.ipAddress, country: order.country }, isAdministrator(order)),
          });
        }
      });
      
      res.json(Array.from(usersMap.values()));
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  // Get orders for a specific user (for admin)
  app.get("/api/admin/users/:email/orders", requireAdmin, async (req, res) => {
    try {
      const orders = await storage.getOrdersByEmail(req.params.email);
      res.json(orders);
    } catch (error) {
      console.error("Error fetching user orders:", error);
      res.status(500).json({ error: "Failed to fetch user orders" });
    }
  });

  // Sync order status from NOWPayments (for admin)
  app.post("/api/admin/orders/sync-status", requireAdmin, async (req, res) => {
    try {
      if (!nowPaymentsService.isConfigured()) {
        return res.status(400).json({ error: "NOWPayments is not configured" });
      }

      const { orderId } = req.body;
      
      if (orderId) {
        // Sync single order
        const order = await storage.getOrderByOrderId(orderId);
        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }
        
        if (!order.paymentId) {
          return res.status(400).json({ error: "Order has no payment ID" });
        }

        try {
          const paymentStatus = await nowPaymentsService.getPaymentStatus(order.paymentId);
          const updatedOrder = await applyOrderGatewayStatus(order, paymentStatus);
          
          res.json({ 
            success: true, 
            orderId, 
            previousStatus: order.status,
            newStatus: updatedOrder.status,
            nowpaymentsStatus: paymentStatus.payment_status
          });
        } catch (err) {
          console.error(`Failed to fetch status for order ${orderId}:`, err);
          res.status(500).json({ error: `Failed to fetch status from NOWPayments: ${err}` });
        }
      } else {
        // Sync all pending orders
        const allOrders = await storage.getAllOrders();
        const pendingOrders = allOrders.filter(o => (o.status === 'pending' || o.status === 'partially_paid' || o.status === 'confirming') && o.paymentId);
        
        const results: Array<{ orderId: string; previousStatus: string; newStatus: string; nowpaymentsStatus?: string; error?: string }> = [];
        
        for (const order of pendingOrders) {
          try {
            const paymentStatus = await nowPaymentsService.getPaymentStatus(order.paymentId!);
            
            const updatedOrder = await applyOrderGatewayStatus(order, paymentStatus);
            
            results.push({
              orderId: order.orderId,
              previousStatus: order.status,
              newStatus: updatedOrder.status,
              nowpaymentsStatus: paymentStatus.payment_status
            });
          } catch (err) {
            results.push({
              orderId: order.orderId,
              previousStatus: order.status,
              newStatus: order.status,
              error: `Failed: ${err}`
            });
          }
        }
        
        res.json({ 
          success: true, 
          synced: results.length,
          results 
        });
      }
    } catch (error) {
      console.error("Error syncing order status:", error);
      res.status(500).json({ error: "Failed to sync order status" });
    }
  });

  // Get all registered users (for admin)
  app.get("/api/admin/registered-users", requireAdmin, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const token = authHeader.substring(7);
      const session = sessions.get(token);

      if (!session || session.expiresAt < new Date() || session.role !== "admin") {
        return res.status(403).json({ error: "Forbidden" });
      }

      const users = await storage.getAllUsers();
      const isAdmin = adminTrackingPredicate(users);
      const safeUsers = users.map(u => sanitizeTracking({
        id: u.id, email: u.email, role: u.role, banned: u.banned,
        creditBalanceCents: u.creditBalanceCents, createdAt: u.createdAt,
        ipAddress: u.ipAddress, country: u.country, lastSeenAt: u.lastSeenAt,
      }, isAdmin(u)));
      res.json(safeUsers);
    } catch (error) {
      console.error("Error fetching registered users:", error);
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  // Admin user management - update user (ban, change password, change email)
  app.patch("/api/admin/users/:userId", requireAdmin, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const token = authHeader.substring(7);
      const session = sessions.get(token);

      if (!session || session.expiresAt < new Date() || session.role !== "admin") {
        return res.status(403).json({ error: "Forbidden" });
      }

      const validatedData = adminUpdateUserSchema.parse(req.body);
      const userId = req.params.userId;

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const updates: Record<string, any> = {};

      if (validatedData.email !== undefined) {
        // Check if email is already taken
        const existingUser = await storage.getUserByEmail(validatedData.email);
        if (existingUser && existingUser.id !== userId) {
          return res.status(400).json({ error: "Email already in use" });
        }
        updates.email = validatedData.email;
      }

      if (validatedData.newPassword !== undefined) {
        updates.password = await hashPassword(validatedData.newPassword);
      }

      if (validatedData.banned !== undefined) {
        updates.banned = validatedData.banned ? 1 : 0;
      }

      if (Object.keys(updates).length > 0) {
        await storage.updateUser(userId, updates);
        if (updates.password !== undefined || updates.email !== undefined || updates.banned === 1) {
          invalidateUserSessions(userId);
        }
      }

      const updatedUser = await storage.getUser(userId);
      if (!updatedUser) {
        return res.status(404).json({ error: "User not found" });
      }

      const safeUser: SafeUser = {
        id: updatedUser.id,
        email: updatedUser.email,
        role: updatedUser.role,
        banned: updatedUser.banned,
        creditBalanceCents: updatedUser.creditBalanceCents,
        createdAt: updatedUser.createdAt,
      };

      res.json({ success: true, user: safeUser });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Validation error" });
      }
      console.error("Error updating user:", error);
      res.status(500).json({ error: "Failed to update user" });
    }
  });

  app.delete("/api/admin/users/:userId", requireAdmin, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const token = authHeader.substring(7);
      const session = sessions.get(token);

      if (!session || session.expiresAt < new Date() || session.role !== "admin") {
        return res.status(403).json({ error: "Forbidden" });
      }

      const userId = req.params.userId;

      if (session.userId === userId) {
        return res.status(400).json({ error: "Cannot delete your own account" });
      }

      const deletedOrdersCount = await creditStorage.deleteUserIfNoCreditRisk(userId);
      invalidateUserSessions(userId);

      res.json({ success: true, deletedOrders: deletedOrdersCount });
    } catch (error) {
      if (error instanceof CreditOperationError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error("Error deleting user:", error);
      res.status(500).json({ error: "Failed to delete user" });
    }
  });

  app.delete("/api/admin/guest-users/:email", requireAdmin, async (req, res) => {
    try {
      const email = decodeURIComponent(req.params.email);
      if (!email || !email.includes("@")) {
        return res.status(400).json({ error: "Invalid email address" });
      }
      const existingUser = await storage.getUserByEmail(email);
      if (existingUser) {
        return res.status(409).json({ error: "This is a registered user. Use the registered user delete instead." });
      }
      const deletedOrdersCount = await storage.deleteOrdersByEmail(email);
      res.json({ success: true, deletedOrders: deletedOrdersCount });
    } catch (error) {
      console.error("Error deleting guest user:", error);
      res.status(500).json({ error: "Failed to delete guest user" });
    }
  });

  // Checkout creates orders only through the server-priced payment workflow.
  // The unused legacy endpoint allowed callers to invent status/amount/delivery fields.
  app.post("/api/orders", requireAdmin, (_req, res) => {
    res.status(410).json({ error: "Create orders through checkout" });
  });

  app.get("/api/orders/:orderId", async (req, res) => {
    try {
      const order = await storage.getOrderByOrderId(req.params.orderId);
      if (!order || !await canAccessOrder(order, getRequestSession(req)?.session, req.get("x-payment-access-token"))) {
        return res.status(404).json({ error: "Order not found" });
      }
      res.json(toCustomerOrder(order, await storage.getOrderItemsByOrderId(order.orderId)));
    } catch {
      res.status(500).json({ error: "Failed to fetch order" });
    }
  });

  app.patch("/api/orders/:id", requireAdmin, async (req, res) => {
    try {
      const validatedData = adminOrderUpdateSchema.parse(req.body);
      const order = await storage.updateOrder(req.params.id, validatedData);
      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }
      
      // Broadcast order update to admin subscribers
      broadcastOrderUpdate("order_updated", order);
      notifyTelegramOrder(order, true);
      
      res.json(order);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      console.error("Error updating order:", error);
      res.status(500).json({ error: "Failed to update order" });
    }
  });

  app.delete("/api/orders/:id", requireAdmin, async (req, res) => {
    try {
      const deleted = await creditStorage.deleteOrderIfNoCreditActivity(req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: "Order not found" });
      }
      res.json({ success: true });
    } catch (error) {
      if (error instanceof CreditOperationError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error("Error deleting order:", error);
      res.status(500).json({ error: "Failed to delete order" });
    }
  });

  // Statistics endpoint
  app.get("/api/statistics", async (req, res) => {
    try {
      const statistics = await storage.getStatistics();
      res.json(statistics);
    } catch (error) {
      console.error("Error fetching statistics:", error);
      res.status(500).json({ error: "Failed to fetch statistics" });
    }
  });

  // Payment settings endpoints
  app.get("/api/settings/payment", async (req, res) => {
    try {
      res.json({
        apiKeyConfigured: nowPaymentsService.isConfigured(),
        ipnSecretConfigured: nowPaymentsService.isIpnConfigured(),
      });
    } catch (error) {
      console.error("Error fetching payment settings:", error);
      res.status(500).json({ error: "Failed to fetch payment settings" });
    }
  });

  app.post("/api/settings/payment", requireAdmin, async (req, res) => {
    try {
      const { apiKey, ipnSecret } = req.body;

      // Save to environment variables and persist to database
      if (apiKey) {
        process.env.NOWPAYMENTS_API_KEY = apiKey;
        await storage.setSetting("nowpayments_api_key", apiKey);
      }
      if (ipnSecret) {
        process.env.NOWPAYMENTS_IPN_SECRET = ipnSecret;
        await storage.setSetting("nowpayments_ipn_secret", ipnSecret);
      }

      res.json({
        success: true,
        apiKeyConfigured: nowPaymentsService.isConfigured(),
        ipnSecretConfigured: nowPaymentsService.isIpnConfigured(),
      });
    } catch (error) {
      console.error("Error saving payment settings:", error);
      res.status(500).json({ error: "Failed to save payment settings" });
    }
  });

  // Referral links record only link/timestamp data. IP and country are used only in the immediate Telegram alert.
  app.get("/r/:code", async (req, res) => {
    const parsedCode = z.string().regex(/^[A-Za-z0-9_-]{6,32}$/).safeParse(req.params.code);
    if (!parsedCode.success) return res.status(404).send("Referral link not found");
    try {
      const [link] = await db.select().from(referralLinks).where(and(eq(referralLinks.code, parsedCode.data), eq(referralLinks.enabled, 1))).limit(1);
      if (!link) return res.status(404).send("Referral link not found");
      const destination = isSafeLocalDestination(link.destination) ? link.destination : "/";
      try {
        await db.insert(referralVisits).values({ referralLinkId: link.id, visitedAt: new Date().toISOString() });
        broadcastReferralUpdate(link.id);
        void notifyReferralVisit(link, req);
      } catch (error) {
        console.error("Referral visit logging failed:", error);
      }
      return res.redirect(302, destination);
    } catch (error) {
      console.error("Referral redirect lookup failed:", error);
      return res.status(503).send("Referral link is temporarily unavailable");
    }
  });

  app.get("/api/admin/referrals", requireAdmin, async (_req, res) => {
    try {
      const { day, week, month } = getManilaPeriodBoundaries();
      const rows = await db.select({ id: referralLinks.id, code: referralLinks.code, label: referralLinks.label, destination: referralLinks.destination, enabled: referralLinks.enabled, createdAt: referralLinks.createdAt, total: sql<number>`count(${referralVisits.id})::int`, daily: sql<number>`count(${referralVisits.id}) filter (where ${referralVisits.visitedAt} >= ${day})::int`, weekly: sql<number>`count(${referralVisits.id}) filter (where ${referralVisits.visitedAt} >= ${week})::int`, monthly: sql<number>`count(${referralVisits.id}) filter (where ${referralVisits.visitedAt} >= ${month})::int` }).from(referralLinks).leftJoin(referralVisits, eq(referralVisits.referralLinkId, referralLinks.id)).groupBy(referralLinks.id).orderBy(desc(referralLinks.createdAt));
      res.json(rows);
    } catch (error) { console.error("Referral list failed:", error); res.status(500).json({ error: "Could not load referral links" }); }
  });
  app.post("/api/admin/referrals", requireAdmin, async (req, res) => {
    try {
      const input = z.object({ label: z.string().trim().min(1).max(120), destination: z.string().trim().max(500).optional().default("/") }).parse(req.body);
      if (!isSafeLocalDestination(input.destination)) return res.status(400).json({ error: "Destination must be a safe path on this site, such as / or /redeem-code" });
      const destination = input.destination;
      const code = randomBytes(6).toString("base64url");
      const [link] = await db.insert(referralLinks).values({ code, label: input.label, destination, createdAt: new Date().toISOString() }).returning();
      res.status(201).json({ ...link, total: 0, daily: 0, weekly: 0, monthly: 0 });
    } catch (error: any) { res.status(error instanceof z.ZodError ? 400 : 500).json({ error: error instanceof z.ZodError ? error.errors[0]?.message : "Could not create referral link" }); }
  });
  app.patch("/api/admin/referrals/:id", requireAdmin, async (req, res) => {
    try {
      const input = z.object({ label: z.string().trim().min(1).max(120).optional(), destination: z.string().trim().max(500).optional(), enabled: z.boolean().optional() }).parse(req.body);
      const updates: any = { ...input };
      if (updates.destination !== undefined && !isSafeLocalDestination(updates.destination)) return res.status(400).json({ error: "Destination must be a safe path on this site, such as / or /redeem-code" });
      const [link] = await db.update(referralLinks).set(updates).where(eq(referralLinks.id, req.params.id)).returning();
      if (!link) return res.status(404).json({ error: "Referral link not found" });
      res.json(link);
    } catch (error: any) { res.status(error instanceof z.ZodError ? 400 : 500).json({ error: error instanceof z.ZodError ? error.errors[0]?.message : "Could not update referral link" }); }
  });
  app.delete("/api/admin/referrals/:id", requireAdmin, async (req, res) => {
    try { const deleted = await db.delete(referralLinks).where(eq(referralLinks.id, req.params.id)).returning(); if (!deleted.length) return res.status(404).json({ error: "Referral link not found" }); res.status(204).send(); } catch { res.status(500).json({ error: "Could not delete referral link" }); }
  });
  // Hosted image library. Files are kept in /uploads outside the build output.
  app.get("/api/admin/images", requireAdmin, async (_req, res) => {
    try { res.json(await listUploadedImages()); } catch (error) { console.error("Image list failed:", error); res.status(500).json({ error: "Could not load image library" }); }
  });
  app.post("/api/admin/images", requireAdmin, imageUploadLimiter, async (req, res) => {
    try {
      const input = z.object({ dataUrl: z.string().min(32), fileName: z.string().max(255).optional() }).parse(req.body);
      res.status(201).json(await saveUploadedImage(input.dataUrl));
    } catch (error: any) { res.status(error instanceof z.ZodError ? 400 : 400).json({ error: error.message || "Image upload failed" }); }
  });
  // Stream binary uploads to disk so the application does not impose an image
  // size cap or buffer the request body in Express before upload completes.
  app.post("/api/admin/images/upload", requireAdmin, imageUploadLimiter, async (req, res) => {
    try {
      res.status(201).json(await saveUploadedImageStream(req));
    } catch (error: any) { res.status(400).json({ error: error.message || "Image upload failed" }); }
  });
  app.delete("/api/admin/images/:name", requireAdmin, async (req, res) => {
    try {
      const name = req.params.name;
      if (!isGeneratedImageName(name)) return res.status(400).json({ error: "Invalid image name" });
      const inUse = (await storage.getAllProducts()).some(product => product.imageUrl === `/uploads/${name}`);
      if (inUse) return res.status(409).json({ error: "This image is currently used by a product. Change that product image before deleting it." });
      await deleteUploadedImage(name);
      res.status(204).send();
    } catch (error: any) { res.status(error?.code === "ENOENT" ? 404 : 500).json({ error: error?.code === "ENOENT" ? "Image not found" : "Could not delete image" }); }
  });
  // Mirai reseller settings and catalog synchronization. The credential is
  // stored encrypted and is never returned to the browser.
  app.get("/api/admin/token-access", requireAdmin, async (_req, res) => {
    try {
      const configured = await miraiConfigured();
      if (!configured) return res.json({ configured: false });
      const [balance, vndPerUsd, activity] = await Promise.all([getMiraiBalance(), getMiraiUsdRate(), storage.getSetting("mirai_activity_log")]);
      res.json({ configured: true, balance, vndPerUsd, activity: toPublicMiraiActivity(parseMiraiActivity(activity)) });
    } catch (error: any) {
      res.status(502).json({ configured: true, error: error.message || "Mirai connection failed" });
    }
  });

  // Viewing an activity secret is intentionally separate from loading the
  // activity list. The current Admin password is required for every request.
  app.post("/api/admin/token-access/activity/:id/reveal", requireAdmin, async (req, res) => {
    const auth = getRequestSession(req);
    if (!auth || auth.session.role !== "admin") return res.status(401).json({ error: "Session expired" });
    if (!canAttemptMiraiReveal(auth.session.userId)) {
      return res.status(429).json({ error: "Too many password attempts. Try again in 10 minutes." });
    }

    try {
      const input = z.object({ password: z.string().min(1).max(256) }).strict().parse(req.body);
      const user = await storage.getUser(auth.session.userId);
      if (!user || user.role !== "admin" || !(await verifyPassword(input.password, user.password))) {
        recordMiraiRevealFailure(auth.session.userId);
        return res.status(401).json({ error: "Admin password is incorrect" });
      }
      miraiRevealAttempts.delete(auth.session.userId);

      const entries = parseMiraiActivity(await storage.getSetting("mirai_activity_log"));
      const entry = entries.find(item => item.id === req.params.id);
      if (!entry) return res.status(404).json({ error: "Activity entry was not found" });
      if (!entry.protectedCode && !entry.protectedApiKey) {
        return res.status(410).json({ error: "Full secrets are unavailable for activity recorded before protected logging was enabled" });
      }

      let code: string | undefined;
      let apiKey: string | undefined;
      try {
        code = entry.protectedCode ? decryptToken(entry.protectedCode) : undefined;
        apiKey = entry.protectedApiKey ? decryptToken(entry.protectedApiKey) : undefined;
      } catch {
        // Do not reveal encryption/decryption details or secret material.
        return res.status(500).json({ error: "This activity secret could not be read" });
      }
      res.json({ id: entry.id, code, apiKey });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Enter your admin password" });
      console.error("Mirai activity reveal failed:", error instanceof Error ? error.message : "unknown error");
      res.status(500).json({ error: "Could not reveal activity secrets" });
    }
  });

  app.post("/api/admin/token-access", requireAdmin, async (req, res) => {
    let previousKey: string | undefined;
    try {
      const input = z.object({ apiKey: z.string().trim().regex(/^MR-.+$/, "Enter a valid Mirai reseller API key"), vndPerUsd: z.coerce.number().min(1000).max(100000).optional() }).parse(req.body);
      const apiKey = input.apiKey;
      if (input.vndPerUsd) await storage.setSetting("mirai_vnd_per_usd", String(input.vndPerUsd));
      previousKey = await storage.getSetting("mirai_reseller_api_key");
      await saveMiraiApiKey(apiKey);
      const result = await syncMiraiProducts();
      res.json({ configured: true, balance: result.balance, products: result.products });
    } catch (error: any) {
      if (previousKey !== undefined) await storage.setSetting("mirai_reseller_api_key", previousKey);
      res.status(error instanceof z.ZodError ? 400 : 502).json({ error: error instanceof z.ZodError ? error.errors[0]?.message : error.message || "Mirai synchronization failed" });
    }
  });

  app.post("/api/admin/token-access/sync", requireAdmin, async (req, res) => {
    try {
      const vndPerUsd = z.coerce.number().min(1000).max(100000).optional().parse(req.body?.vndPerUsd);
      if (vndPerUsd) await storage.setSetting("mirai_vnd_per_usd", String(vndPerUsd));
      const result = await syncMiraiProducts();
      res.json({ balance: result.balance, products: result.products });
    } catch (error: any) {
      res.status(502).json({ error: error.message || "Mirai synchronization failed" });
    }
  });

  app.delete("/api/admin/token-access", requireAdmin, async (_req, res) => {
    await clearMiraiApiKey();
    res.status(204).send();
  });

  // VietCod reseller settings. The secret is encrypted at rest and is
  // never returned to the browser. New catalog products are imported disabled
  // so an administrator can review and price them before publishing.
  app.get("/api/admin/unlimited-access", requireAdmin, async (_req, res) => {
    const configured = await vietcodConfigured();
    const [activity, vndPerUsd] = await Promise.all([
      storage.getSetting("vietcod_activity_log"),
      getVietcodUsdRate(),
    ]);
    let balance: Awaited<ReturnType<typeof getVietcodBalance>> | undefined;
    let connectionError: string | undefined;
    if (configured) {
      try { balance = await getVietcodBalance(); }
      catch { connectionError = "VietCod connection failed"; }
    }
    res.json({ configured, activity: toPublicVietcodActivity(parseVietcodActivity(activity)), ...(balance ? { balance: { balanceVnd: balance.balanceVnd, balanceUsd: balance.balanceUsd } } : {}), ...(connectionError ? { error: connectionError } : {}), vndPerUsd });
  });

  app.post("/api/admin/unlimited-access/activity/:id/reveal", requireAdmin, async (req, res) => {
    const auth = getRequestSession(req);
    if (!auth || auth.session.role !== "admin") return res.status(401).json({ error: "Session expired" });
    if (!canAttemptMiraiReveal(auth.session.userId)) return res.status(429).json({ error: "Too many password attempts. Try again in 10 minutes." });
    try {
      const input = z.object({ password: z.string().min(1).max(256) }).strict().parse(req.body);
      const user = await storage.getUser(auth.session.userId);
      if (!user || user.role !== "admin" || !(await verifyPassword(input.password, user.password))) {
        recordMiraiRevealFailure(auth.session.userId);
        return res.status(401).json({ error: "Admin password is incorrect" });
      }
      miraiRevealAttempts.delete(auth.session.userId);
      const entry = parseVietcodActivity(await storage.getSetting("vietcod_activity_log")).find(item => item.id === req.params.id);
      if (!entry) return res.status(404).json({ error: "Activity entry was not found" });
      if (!entry.protectedApiKey) return res.status(410).json({ error: "Full API key is unavailable for this activity entry" });
      res.json({ id: entry.id, apiKey: decryptToken(entry.protectedApiKey) });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Enter your admin password" });
      console.error("VietCod activity reveal failed:", error instanceof Error ? error.message : "unknown error");
      res.status(500).json({ error: "Could not reveal activity API key" });
    }
  });

  app.post("/api/admin/unlimited-access", requireAdmin, async (req, res) => {
    let previousKey: string | undefined;
    let previousRate: string | undefined;
    try {
      const input = z.object({
        apiKey: z.string().trim().regex(/^rsl_[A-Za-z0-9_-]{20,}$/, "Enter a valid reseller API key"),
        vndPerUsd: z.coerce.number().min(1000).max(100000).optional(),
      }).parse(req.body);
      previousKey = await storage.getSetting("vietcod_reseller_api_key");
      previousRate = await storage.getSetting("vietcod_vnd_per_usd");
      if (input.vndPerUsd) await storage.setSetting("vietcod_vnd_per_usd", String(input.vndPerUsd));
      await saveVietcodApiKey(input.apiKey);
      const result = await syncVietcodProducts();
      res.json({ configured: true, balance: { balanceVnd: result.balance.balanceVnd, balanceUsd: result.balance.balanceUsd }, products: result.products });
    } catch (error: any) {
      if (previousKey !== undefined) await storage.setSetting("vietcod_reseller_api_key", previousKey);
      else await clearVietcodApiKey();
      if (previousRate !== undefined) await storage.setSetting("vietcod_vnd_per_usd", previousRate);
      res.status(error instanceof z.ZodError ? 400 : 502).json({ error: error instanceof z.ZodError ? error.errors[0]?.message : "VietCod catalog synchronization failed" });
    }
  });

  app.post("/api/admin/unlimited-access/sync", requireAdmin, async (req, res) => {
    try {
      const vndPerUsd = z.coerce.number().min(1000).max(100000).optional().parse(req.body?.vndPerUsd);
      if (vndPerUsd) await storage.setSetting("vietcod_vnd_per_usd", String(vndPerUsd));
      const result = await syncVietcodProducts();
      res.json({ balance: { balanceVnd: result.balance.balanceVnd, balanceUsd: result.balance.balanceUsd }, products: result.products });
    } catch (error: any) {
      res.status(502).json({ error: "VietCod catalog synchronization failed" });
    }
  });

  app.delete("/api/admin/unlimited-access", requireAdmin, async (_req, res) => {
    await clearVietcodApiKey();
    res.status(204).send();
  });

  async function resolveVietcodAccess(apiKey: string): Promise<{ orderNo: string; setup?: VietcodSetupProfile }> {
    const hash = vietcodKeyHash(apiKey);
    const [item] = await db.select({ orderNo: orderItems.providerOrderNo, providerModels: orderItems.providerModels, productId: orderItems.productId, providerPackageCode: orderItems.providerPackageCode })
      .from(orderItems)
      .where(eq(orderItems.providerApiKeyHash, hash))
      .limit(1);
    if (!item?.orderNo) throw new CreditAccessError("This API key was not issued by this store or cannot be checked yet.", 400);
    const product = await storage.getProduct(item.productId);
    const storedSetup = parseVietcodSetupProfile(item.providerModels);
    const [codeProductId, codePackageId] = (item.providerPackageCode || product?.providerPackageCode || "").split("::", 2);
    const productId = storedSetup?.productId || codeProductId;
    const setup = deriveVietcodSetupProfile({
      productId,
      packageId: storedSetup?.packageId || codePackageId,
      productName: storedSetup?.productName || product?.name,
      models: storedSetup?.models?.length ? storedSetup.models : productId === "cg-api-key-deepseek" ? ["deepseek-v4.1"] : undefined,
      endpoint: storedSetup?.endpoint,
    });
    return { orderNo: item.orderNo, setup };
  }

  async function resolveVietcodOrderNo(apiKey: string): Promise<string> {
    return (await resolveVietcodAccess(apiKey)).orderNo;
  }

  async function checkVietcodAccessKey(apiKey: string): Promise<Record<string, unknown>> {
    // VietCod's usage service is the source of truth for key validity, model
    // access, quota, expiry, and request history. A local order is only an
    // optional source of the exact purchased product profile.
    let setup: VietcodSetupProfile | undefined;
    try { setup = (await resolveVietcodAccess(apiKey)).setup; } catch {}
    try { return await checkVietcodKey(apiKey, setup); }
    catch (error) {
      if (error instanceof TypeError || error instanceof DOMException && error.name === "TimeoutError") {
        throw new CreditAccessError("Usage verification is temporarily unavailable. Please try again shortly.", 502);
      }
      const upstreamStatus = error && typeof error === "object" && "status" in error ? Number(error.status) : 400;
      const status = upstreamStatus === 429 ? 429 : upstreamStatus >= 500 ? 502 : 400;
      if (status === 429) throw new CreditAccessError("Too many key checks. Please try again shortly.", 429);
      if (status >= 500) throw new CreditAccessError("API key verification is temporarily unavailable. Please try again shortly.", 502);
      throw new CreditAccessError("This API key could not be verified.", 400);
    }
  }

  const looksLikeVietcodKey = (apiKey: string) => /^sk-[A-Za-z0-9][A-Za-z0-9_-]{5,298}$/.test(apiKey.trim());

  // Customer access portal. These routes keep the upstream service and
  // reseller credential entirely on the server side.
  app.get("/api/access/catalog", async (_req, res) => {
    try {
      const [{ packages, stale, fetchedAt }, storeProducts] = await Promise.all([getMiraiPackagesForAccessCatalog(), storage.getAllProducts()]);
      res.json(packages.map(pkg => {
        const product = storeProducts.find(item => item.providerPackageCode === pkg.code);
        return { ...publicMiraiPackageMetadata(pkg), code: pkg.code, group: product?.category || providerCategory(pkg.group), name: product?.name || providerProductName(pkg), quotaTokens: pkg.quota_tokens, durationSeconds: pkg.duration_seconds, models: pkg.models || [], priceUsd: product?.price, available: Boolean(product?.enabled === 1 && product?.providerAvailable !== 0), stale, fetchedAt };
      }));
    } catch {
      res.status(503).json({ error: "Access catalog is temporarily unavailable" });
    }
  });

  // Per-model catalog used by the public Models & pricing table. Ratios and
  // active flags come from the live upstream catalog; groups and plan prices
  // are resolved against the store's own products so admin price changes flow
  // through without a second source of truth.
  app.get("/api/access/models", async (_req, res) => {
    try {
      const [catalog, storeProducts] = await Promise.all([
        getMiraiModelCatalog(),
        storage.getAllProducts(),
      ]);
      const productsByCode = new Map(storeProducts.filter(product => product.providerPackageCode)
        .map(product => [product.providerPackageCode!, product]));
      // The public catalog includes package codes, exact model membership, and
      // groups, so model browsing remains useful even before reseller setup.
      // Retail prices are never used here; BuyBit product prices are authoritative.
      const plans = (catalog.packages || []).map(pkg => {
        const product = productsByCode.get(pkg.code);
        const group = pkg.group || product?.category || providerCategory(pkg.group);
        return {
          ...publicMiraiPackageMetadata(pkg),
          code: pkg.code,
          group,
          name: product?.name || providerProductName(pkg),
          quotaTokens: pkg.quota_tokens,
          durationSeconds: pkg.duration_seconds,
          models: pkg.models || [],
          priceUsd: product?.price,
          available: Boolean(product?.enabled === 1 && product?.providerAvailable !== 0 && product.stock > 0),
        };
      });
      const memberships = new Map<string, Set<string>>();
      for (const plan of plans) {
        for (const model of plan.models) {
          const groups = memberships.get(model) || new Set<string>();
          groups.add(plan.group);
          memberships.set(model, groups);
        }
      }
      const models = catalog.models.map(model => {
        const upstreamGroups = Array.isArray(model.groups) ? model.groups.filter((group): group is string => typeof group === "string") : [];
        return {
          ...model,
          id: model.model,
          ratio: model.ratio,
          active: typeof model.active === "boolean" ? model.active : null,
          groups: [...new Set([...upstreamGroups, ...(memberships.get(model.model) || [])])],
        };
      });
      res.json({ models, plans, businessDay: catalog.business_day || null, stale: catalog.stale === true, fetchedAt: catalog.fetched_at || null });
    } catch {
      res.status(503).json({ error: "Model catalog is temporarily unavailable" });
    }
  });

  // MS codes use a separate customer-access service. The storefront identifies
  // the code server-side and never sends reseller credentials to either service.
  app.get("/api/access/sub/catalog", async (_req, res) => {
    try { res.json(await getMiraiSubCatalog()); }
    catch { res.status(503).json({ error: "Additional access catalog is temporarily unavailable" }); }
  });

  app.post("/api/access/redeem", async (req, res) => {
    try {
      const code = z.string().trim().min(6).max(200).parse(req.body.code);
      if (isMiraiSubCode(code)) {
        const result = await redeemMiraiSubCode(code);
        try { await addMiraiActivity(req, "redeem_new", code, result.api_key); } catch { console.error("Redeem succeeded; activity log could not be updated."); }
        return res.json(result);
      }
      const result = await redeemAccessCode(code);
      try { await addMiraiActivity(req, "redeem_new", code, result.api_key); } catch { console.error("Redeem succeeded; activity log could not be updated."); }
      res.json({ ...result, provider: "primary" });
    } catch (error) {
      res.status(error instanceof CreditAccessError ? error.status : error instanceof z.ZodError ? 400 : 502).json({ error: error instanceof CreditAccessError ? error.message : error instanceof z.ZodError ? "Enter a valid access code" : "This access code could not be redeemed" });
    }
  });

  app.post("/api/access/preview", async (req, res) => {
    try {
      const code = z.string().trim().min(6).max(200).parse(req.body.code);
      if (isMiraiSubCode(code)) {
        const result = await previewMiraiSubCode(code);
        const { source: _source, ...safeResult } = result;
        return res.json({ ...safeResult, package_name: safeResult.usd !== undefined ? `$${safeResult.usd} ${String(safeResult.family || "").toUpperCase()} access` : "Access package", provider: "sub" });
      }
      res.json({ ...(await previewAccessCode(code)), provider: "primary" });
    } catch (error) {
      res.status(error instanceof CreditAccessError ? error.status : error instanceof z.ZodError ? 400 : 502).json({ error: error instanceof CreditAccessError ? error.message : error instanceof z.ZodError ? "Enter a valid access code" : "This access code could not be checked" });
    }
  });

  app.post("/api/access/renew", async (req, res) => {
    try {
      const input = z.object({ code: z.string().trim().min(6).max(200), apiKey: z.string().trim().min(6).max(300) }).parse(req.body);
      if (isMiraiSubCode(input.code)) {
        const result = await redeemMiraiSubCode(input.code, input.apiKey);
        try { await addMiraiActivity(req, "redeem_renew", input.code, input.apiKey); } catch { console.error("Renewal succeeded; activity log could not be updated."); }
        return res.json(result);
      }
      const result = await renewAccessCode(input.code, input.apiKey);
      try { await addMiraiActivity(req, "redeem_renew", input.code, input.apiKey); } catch { console.error("Renewal succeeded; activity log could not be updated."); }
      res.json({ ...result, provider: "primary" });
    } catch (error) {
      res.status(error instanceof CreditAccessError ? error.status : error instanceof z.ZodError ? 400 : 502).json({ error: error instanceof CreditAccessError ? error.message : error instanceof z.ZodError ? "Enter both the access code and API key" : "This access key could not be renewed" });
    }
  });

  app.post("/api/access/history", async (req, res) => {
    try {
      const input = z.object({ apiKey: z.string().trim().min(6).max(300).optional(), provider: z.enum(["primary", "sub", "vietcod", "unlimited"]).optional(), page: z.coerce.number().int().min(1).max(1000).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional() }).parse(req.body);
      if (input.provider === "sub") {
        if (!input.apiKey) return res.status(400).json({ error: "Enter an API key" });
        const data = await getMiraiSubHistory(input.apiKey);
        return res.json({ items: (data.items || []).map(normalizeCreditHistory), total_pages: 1 });
      }
      if (input.provider === "vietcod" || input.provider === "unlimited") {
        if (!input.apiKey || !looksLikeVietcodKey(input.apiKey)) return res.status(400).json({ error: "Enter a valid API key" });
        const usage = await checkVietcodAccessKey(input.apiKey);
        const items = Array.isArray(usage.items) ? usage.items : Array.isArray(usage.history) ? usage.history : [];
        return res.json({ items, total_pages: 1 });
      }
      const cookie = forwardedUsageCookie(req.headers.cookie);
      const upstream = await proxyPublicApi("/usage/history", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify({ page: input.page || 1, page_size: input.pageSize || 50 }) });
      forwardUsageSessionCookie(upstream, res);
      const text = await upstream.text(); const body = JSON.parse(text || "{}");
      if (!upstream.ok || body.success === false) return res.status(upstream.status).json({ error: body.message || "Request history is unavailable" });
      res.json(body.data ?? body);
    } catch { res.status(502).json({ error: "Request history is temporarily unavailable" }); }
  });

  app.post("/api/access/refresh", async (req, res) => {
    try {
      const input = z.object({ apiKey: z.string().trim().min(6).max(300).optional(), provider: z.enum(["primary", "sub", "vietcod", "unlimited"]).optional() }).parse(req.body || {});
      if (input.provider === "sub") {
        if (!input.apiKey) return res.status(400).json({ error: "Enter an API key" });
        const result = await checkMiraiSubKey(input.apiKey);
        const { source: _source, ...safeResult } = result;
        return res.json({ ...safeResult, provider: "sub" });
      }
      if (input.provider === "vietcod" || input.provider === "unlimited") {
        if (!input.apiKey || !looksLikeVietcodKey(input.apiKey)) return res.status(400).json({ error: "Enter a valid API key" });
        return res.json(await checkVietcodAccessKey(input.apiKey));
      }
      const cookie = forwardedUsageCookie(req.headers.cookie);
      const upstream = await proxyPublicApi("/usage/refresh", { method: "POST", headers: { Accept: "application/json", ...(cookie ? { Cookie: cookie } : {}) } });
      forwardUsageSessionCookie(upstream, res);
      const text = await upstream.text(); const body = JSON.parse(text || "{}");
      if (!upstream.ok || body.success === false) return res.status(upstream.status).json({ error: body.message || "API key status is unavailable" });
      res.json({ ...(body.data ?? body), provider: "primary" });
    } catch { res.status(502).json({ error: "API key status is temporarily unavailable" }); }
  });

  app.post("/api/access/check", async (req, res) => {
    try {
      const input = z.object({ apiKey: z.string().trim().min(6).max(300), provider: z.enum(["primary", "sub", "vietcod", "unlimited"]).optional() }).parse(req.body);
      if (input.provider === "vietcod" || input.provider === "unlimited") {
        if (!looksLikeVietcodKey(input.apiKey)) return res.status(400).json({ error: "Enter a valid API key" });
        const usage = await checkVietcodAccessKey(input.apiKey);
        try { await addVietcodActivity("check", input.apiKey, requestIdentity(req)); } catch { console.error("VietCod key check succeeded; activity log could not be updated."); }
        return res.json(usage);
      }
      // Keys purchased from this store have a local hash record, so route
      // them directly without disclosing them to the other providers.
      if (!input.provider) {
        let locallyIssuedVietcod = false;
        try { await resolveVietcodOrderNo(input.apiKey); locallyIssuedVietcod = true; } catch {}
        if (locallyIssuedVietcod) {
          const usage = await checkVietcodAccessKey(input.apiKey);
          try { await addVietcodActivity("check", input.apiKey, requestIdentity(req)); } catch { console.error("VietCod key check succeeded; activity log could not be updated."); }
          return res.json(usage);
        }
      }
      const requestedProvider = input.provider;
      let result: { provider: "primary" | "sub" | "vietcod"; value: any } | undefined;
      let firstError: unknown;
      try {
        result = await checkAccessProviders({
          primary: async () => {
            const upstream = await proxyPublicApi("/usage/check", {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "application/json", Origin: "https://miraiapi.com", ...(forwardedUsageCookie(req.headers.cookie) ? { Cookie: forwardedUsageCookie(req.headers.cookie)! } : {}) },
              body: JSON.stringify({ api_key: input.apiKey }), redirect: "manual", signal: AbortSignal.timeout(15000),
            });
            const body = await upstream.json().catch(() => null);
            if (!upstream.ok || !body || body.success === false) {
              throw new CreditAccessError(upstream.status === 429 ? "Too many key checks. Please try again shortly." : upstream.ok || upstream.status < 500 ? "This API key could not be verified." : "API key verification is temporarily unavailable. Please try again shortly.", upstream.status === 429 ? 429 : upstream.ok || upstream.status < 500 ? 400 : 502);
            }
            forwardUsageSessionCookie(upstream, res);
            return body.data ?? body;
          },
          sub: () => checkMiraiSubKey(input.apiKey),
          ...(input.provider ? {} : { vietcod: () => checkVietcodAccessKey(input.apiKey) }),
        }, requestedProvider);
      } catch (error) {
        firstError = error;
      }
      let resolvedResult: { provider: "primary" | "sub" | "vietcod"; value: any } | undefined = result as any;
      if (!resolvedResult) throw firstError || new CreditAccessError("This API key could not be verified.", 400);
      const { source: _source, ...safeResult } = resolvedResult.value;
      if (resolvedResult.provider === "vietcod") {
        try { await addVietcodActivity("check", input.apiKey, requestIdentity(req)); } catch { console.error("VietCod key check succeeded; activity log could not be updated."); }
      } else {
        try { await addMiraiActivity(req, "check", input.apiKey, input.apiKey); } catch { console.error("API-key check succeeded; activity log could not be updated."); }
      }
      res.json({ ...safeResult, provider: resolvedResult.provider === "vietcod" ? "unlimited" : resolvedResult.provider });
    } catch (error) { res.status(error instanceof CreditAccessError ? error.status : error instanceof z.ZodError ? 400 : 502).json({ error: error instanceof CreditAccessError ? error.message : error instanceof z.ZodError ? "Enter a valid API key" : "The API key could not be checked" }); }
  });

  const forwardCustomerApi = async (req: Request, res: Response, routePrefix: RegExp, upstreamRequest = forwardAccessApi, ...fallbackArgs: unknown[]) => {
    const lockedVietcod = fallbackArgs[fallbackArgs.length - 1] === true;
    const fallbacks = fallbackArgs.filter((item): item is typeof forwardAccessApi => typeof item === "function");
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const upstreamPath = req.originalUrl.replace(routePrefix, "") || "/";
      const headers: Record<string, string> = {};
      if (typeof req.headers.authorization === "string") headers.Authorization = req.headers.authorization;
      if (typeof req.headers["x-api-key"] === "string") headers["x-api-key"] = req.headers["x-api-key"];
      if (typeof req.headers["x-goog-api-key"] === "string") headers["x-goog-api-key"] = req.headers["x-goog-api-key"];
      // Anthropic-compatible clients require their protocol headers. Forward
      // only compatibility headers; Host and hop-by-hop headers stay local.
      if (typeof req.headers["anthropic-version"] === "string") headers["anthropic-version"] = req.headers["anthropic-version"];
      if (typeof req.headers["anthropic-beta"] === "string") headers["anthropic-beta"] = req.headers["anthropic-beta"];
      if (typeof req.headers.accept === "string") headers.Accept = req.headers.accept;
      if (typeof req.headers["content-type"] === "string") headers["Content-Type"] = req.headers["content-type"];
      const hasBody = !["GET", "HEAD"].includes(req.method) && req.body !== undefined;
      const requestInit = { method: req.method, headers, body: hasBody ? JSON.stringify(req.body) : undefined, signal: controller.signal };
      const authorization = headers.Authorization || headers["x-api-key"] || headers["x-goog-api-key"] || "";
      const apiKey = authorization.replace(/^Bearer\s+/i, "").trim();
      // All providers issue sk- keys. Never infer VietCod identity from key shape.
      let vietcodKey = lockedVietcod;
      if (!lockedVietcod && apiKey) {
        try { await resolveVietcodOrderNo(apiKey); vietcodKey = true; } catch {}
      }
      if (lockedVietcod && !looksLikeVietcodKey(apiKey)) {
        return res.status(401).json({ error: "Enter a valid API key." });
      }
      if (vietcodKey) {
        try {
          await resolveVietcodOrderNo(apiKey);
        } catch {
          return res.status(401).json({ error: "This API key is not active or was not issued by this store." });
        }
      }
      const vietcodUpstream = lockedVietcod ? upstreamRequest : fallbacks[fallbacks.length - 1];
      if (lockedVietcod && !vietcodUpstream) {
        return res.status(404).json({ error: "API gateway route is unavailable." });
      }
      if (vietcodKey && !vietcodUpstream) {
        return res.status(404).json({ error: "Use the standard BuyBit API gateway path for this key." });
      }
      // Provider-specific keys never fall through to another upstream. In
      // particular, do not disclose a VietCod key after an auth rejection.
      let upstream = await (vietcodKey ? vietcodUpstream! : upstreamRequest)(upstreamPath, requestInit);
      // Keys from the different access providers intentionally share the same
      // public BuyBit hostname. Try the next internal gateway only after an
      // authentication rejection; never send a valid response through a
      // second provider.
      for (const fallbackUpstream of vietcodKey ? [] : fallbacks) {
        if (upstream.status !== 401 && upstream.status !== 403) break;
        try { await upstream.body?.cancel(); } catch {}
        upstream = await fallbackUpstream(upstreamPath, requestInit);
      }
      for (const header of ["content-type", "cache-control", "retry-after", "x-request-id", "request-id", "openai-processing-ms"]) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      res.status(upstream.status);
      if (!upstream.body) return res.end();
      if (vietcodKey && upstream.ok && /^\/(?:images|videos)(?:[/?]|$)/i.test(upstreamPath) && upstream.headers.get("content-type")?.toLowerCase().includes("application/json")) {
          try {
            const payload = publicMediaResponse(await upstream.json(), publicAccessOrigin(req));
            return res.type("application/json").json(payload);
          } catch {
            return res.status(502).type("application/json").json({ error: { message: "Media delivery details are unavailable through the BuyBit gateway." } });
          }
      }
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(Buffer.from(value))) await new Promise<void>(resolve => res.once("drain", resolve));
        }
        res.end();
      } finally {
        reader.releaseLock();
      }
    } catch {
      if (!res.headersSent) res.status(502).json({ error: "Access service is temporarily unavailable" });
      else res.end();
    }
  };

  // Dedicated BuyBit routes for USD-credit keys. They prevent a slow retry through
  // the token-quota gateway, while keeping the customer-facing hostname BuyBit.
  app.all("/credit/v1/*", (req, res) => forwardCustomerApi(req, res, /^\/credit\/v1/, forwardMiraiSubApi));
  app.all("/credit/anthropic/*", (req, res) => forwardCustomerApi(req, res, /^\/credit\/anthropic/, forwardMiraiSubAnthropicApi));

  // Public, BuyBit-branded OpenAI-compatible gateway. Keep the legacy path
  // for existing customers that previously copied its configuration.
  app.all("/v1/*", (req, res) => forwardCustomerApi(req, res, /^\/v1/, forwardAccessApi, forwardMiraiSubApi, forwardVietcodApi));
  // Claude-compatible clients append /v1/messages to this base URL. Stripping
  // /anthropic preserves that path for the same authenticated upstream.
  app.all("/anthropic/*", (req, res) => forwardCustomerApi(req, res, /^\/anthropic/, forwardAnthropicAccessApi, forwardMiraiSubAnthropicApi, forwardVietcodAnthropicApi));
  // Legacy provider-labeled routes remain for previously issued configurations.
  app.all("/vietcod/v1/*", (req, res) => forwardCustomerApi(req, res, /^\/vietcod\/v1/, forwardVietcodApi, true));
  app.all("/vietcod/anthropic/*", (req, res) => forwardCustomerApi(req, res, /^\/vietcod\/anthropic/, forwardVietcodAnthropicApi, true));
  app.all("/api/access/v1/*", (req, res) => forwardCustomerApi(req, res, /^\/api\/access\/v1/));
  // Compatibility aliases for any early configuration copied during rollout.
  app.all("/sub/v1/*", (req, res) => forwardCustomerApi(req, res, /^\/sub\/v1/, forwardMiraiSubApi));
  app.all("/sub/anthropic/*", (req, res) => forwardCustomerApi(req, res, /^\/sub\/anthropic/, forwardMiraiSubAnthropicApi));

  app.get("/api/access/install/:app", async (req, res) => {
    const appName = req.params.app.toLowerCase();
    if (!installerApps.has(appName)) return res.status(404).type("text/plain").send("Installer not found");
    try {
      const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      // A store-issued VietCod key must never be sent to the legacy Mirai
      // installer. The redeem page supplies a BuyBit-branded manual config for
      // these keys; reject accidental direct installer calls safely.
      if (appName === "vietcode") {
        const key = new URLSearchParams(query).get("key");
        if (key) {
          try {
            await resolveVietcodOrderNo(key);
            return res.status(400).type("text/plain").send("Use the generated BuyBit configuration for this API key.");
          } catch {
            // Not a store-issued VietCod key; keep the existing installer path.
          }
        }
      }
      const upstream = await forwardAccessInstaller(appName, query);
      if (!upstream.ok) return res.status(upstream.status).type("text/plain").send("Installer is temporarily unavailable");
      const content = await upstream.text();
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", upstream.headers.get("content-type") || "text/plain; charset=utf-8");
      res.send(rewriteInstaller(content, publicAccessOrigin(req)));
    } catch (error) {
      console.error("Access installer proxy failed:", error);
      res.status(502).type("text/plain").send("Installer is temporarily unavailable");
    }
  });

  // Theme settings endpoints (GET is public for visitors to see theme, POST is admin-only)
  app.get("/api/settings/theme", async (req, res) => {
    try {
      const primaryHue = await storage.getSetting("theme_primary_hue");
      const primarySaturation = await storage.getSetting("theme_primary_saturation");
      const primaryLightness = await storage.getSetting("theme_primary_lightness");
      res.json({
        primaryHue: primaryHue ? parseInt(primaryHue) : 185,
        primarySaturation: primarySaturation ? parseInt(primarySaturation) : 80,
        primaryLightness: primaryLightness ? parseInt(primaryLightness) : 50,
      });
    } catch (error) {
      console.error("Error fetching theme settings:", error);
      res.status(500).json({ error: "Failed to fetch theme settings" });
    }
  });

  app.post("/api/settings/theme", requireAdmin, async (req, res) => {
    try {
      const { primaryHue, primarySaturation, primaryLightness } = req.body;
      
      const hue = typeof primaryHue === 'number' ? Math.max(0, Math.min(360, primaryHue)) : undefined;
      const saturation = typeof primarySaturation === 'number' ? Math.max(0, Math.min(100, primarySaturation)) : undefined;
      const lightness = typeof primaryLightness === 'number' ? Math.max(20, Math.min(80, primaryLightness)) : undefined;
      
      if (hue !== undefined) {
        await storage.setSetting("theme_primary_hue", String(hue));
      }
      if (saturation !== undefined) {
        await storage.setSetting("theme_primary_saturation", String(saturation));
      }
      if (lightness !== undefined) {
        await storage.setSetting("theme_primary_lightness", String(lightness));
      }
      
      // Clear server-side theme cache so next HTML request gets new theme
      clearThemeCache();
      
      // Broadcast theme update to all connected clients
      const savedHue = hue ?? (Number(await storage.getSetting("theme_primary_hue")) || 185);
      const savedSaturation = saturation ?? (Number(await storage.getSetting("theme_primary_saturation")) || 80);
      const savedLightness = lightness ?? (Number(await storage.getSetting("theme_primary_lightness")) || 50);
      broadcastThemeUpdate({
        primaryHue: savedHue,
        primarySaturation: savedSaturation,
        primaryLightness: savedLightness
      });
      
      res.json({ success: true });
    } catch (error) {
      console.error("Error saving theme settings:", error);
      res.status(500).json({ error: "Failed to save theme settings" });
    }
  });

  // Shop settings endpoints
  app.get("/api/settings/shop", async (req, res) => {
    try {
      const shopName = await storage.getSetting("shop_name") || "";
      const shopLogo = await storage.getSetting("shop_logo") || "";
      const bannerUrl = await storage.getSetting("banner_url") || "";
      const announcementEnabled = (await storage.getSetting("announcement_enabled")) === "true";
      const announcementText = await storage.getSetting("announcement_text") || "";
      const statusCardsEnabled = (await storage.getSetting("status_cards_enabled")) !== "false";
      res.json({ shopName, shopLogo, bannerUrl, announcementEnabled, announcementText, statusCardsEnabled });
    } catch (error) {
      console.error("Error fetching shop settings:", error);
      res.status(500).json({ error: "Failed to fetch shop settings" });
    }
  });

  app.post("/api/settings/shop", requireAdmin, async (req, res) => {
    try {
      const { shopName, shopLogo, bannerUrl } = req.body;
      if (shopName !== undefined) {
        await storage.setSetting("shop_name", shopName);
      }
      if (shopLogo !== undefined) {
        await storage.setSetting("shop_logo", shopLogo);
      }
      if (bannerUrl !== undefined) {
        await storage.setSetting("banner_url", bannerUrl);
      }
      const { announcementEnabled, announcementText } = req.body;
      if (announcementEnabled !== undefined) {
        await storage.setSetting("announcement_enabled", String(announcementEnabled));
      }
      if (announcementText !== undefined) {
        await storage.setSetting("announcement_text", announcementText);
      }
      if (typeof req.body.statusCardsEnabled === "boolean") {
        await storage.setSetting("status_cards_enabled", String(req.body.statusCardsEnabled));
      }
      
      // Broadcast shop settings update via WebSocket
      broadcastProductUpdate("settings_updated" as any, { type: "shop" });
      
      res.json({ success: true });
    } catch (error) {
      console.error("Error saving shop settings:", error);
      res.status(500).json({ error: "Failed to save shop settings" });
    }
  });

  // Social widget settings endpoints
  app.get("/api/settings/social", async (req, res) => {
    try {
      const widgetEnabled = await storage.getSetting("social_widget_enabled");
      const widgetTitle = await storage.getSetting("social_widget_title") || "Connect With Us";
      const widgetSubtitle = await storage.getSetting("social_widget_subtitle") || "Get in touch through our channels";
      const linksJson = await storage.getSetting("social_widget_links") || "[]";
      
      let links = [];
      try {
        links = JSON.parse(linksJson);
      } catch {
        links = [];
      }
      
      res.json({ 
        widgetEnabled: widgetEnabled !== "false",
        widgetTitle, 
        widgetSubtitle,
        links 
      });
    } catch (error) {
      console.error("Error fetching social settings:", error);
      res.status(500).json({ error: "Failed to fetch social settings" });
    }
  });

  app.post("/api/settings/social", requireAdmin, async (req, res) => {
    try {
      const { widgetEnabled, widgetTitle, widgetSubtitle, links } = req.body;
      
      if (widgetEnabled !== undefined) {
        await storage.setSetting("social_widget_enabled", widgetEnabled ? "true" : "false");
      }
      if (widgetTitle !== undefined) {
        await storage.setSetting("social_widget_title", widgetTitle);
      }
      if (widgetSubtitle !== undefined) {
        await storage.setSetting("social_widget_subtitle", widgetSubtitle);
      }
      if (links !== undefined) {
        await storage.setSetting("social_widget_links", JSON.stringify(links));
      }
      
      res.json({ success: true });
    } catch (error) {
      console.error("Error saving social settings:", error);
      res.status(500).json({ error: "Failed to save social settings" });
    }
  });

  // reCAPTCHA settings endpoints
  app.get("/api/settings/recaptcha", async (req, res) => {
    try {
      const siteKey = await storage.getSetting("recaptcha_site_key") || "";
      const secretKey = await storage.getSetting("recaptcha_secret_key") || "";
      res.json({ 
        siteKeyConfigured: !!siteKey,
        secretKeyConfigured: !!secretKey,
        siteKey: siteKey && secretKey ? siteKey : "",
        enabled: !!siteKey && !!secretKey,
      });
    } catch (error) {
      console.error("Error fetching reCAPTCHA settings:", error);
      res.status(500).json({ error: "Failed to fetch reCAPTCHA settings" });
    }
  });

  app.post("/api/settings/recaptcha", requireAdmin, async (req, res) => {
    try {
      const { siteKey, secretKey } = req.body;
      if (siteKey !== undefined) {
        await storage.setSetting("recaptcha_site_key", siteKey);
        process.env.VITE_RECAPTCHA_SITE_KEY = siteKey;
      }
      if (secretKey !== undefined) {
        await storage.setSetting("recaptcha_secret_key", secretKey);
        process.env.RECAPTCHA_SECRET_KEY = secretKey;
      }
      res.json({ success: true });
    } catch (error) {
      console.error("Error saving reCAPTCHA settings:", error);
      res.status(500).json({ error: "Failed to save reCAPTCHA settings" });
    }
  });

  // Get available cryptocurrencies
  app.get("/api/status", async (_req, res) => {
    try {
      res.json(await getSystemStatusSnapshot());
    } catch (error) {
      console.error("Error fetching status:", error);
      res.status(500).json({ error: "Failed to fetch status" });
    }
  });

  app.get("/api/payments/currencies", async (req, res) => {
    try {
      if (!nowPaymentsService.isConfigured()) {
        return res.status(400).json({ error: "Payment gateway not configured" });
      }
      const currencies = await nowPaymentsService.getAvailableCurrencies();
      res.json({ currencies });
    } catch (error) {
      console.error("Error fetching currencies:", error);
      res.status(500).json({ error: "Failed to fetch currencies" });
    }
  });

  app.get("/api/credit/activity", async (req, res) => {
    const auth = getRequestSession(req);
    if (!auth) return res.status(401).json({ error: "Not authenticated" });
    try {
      const activity = await creditStorage.getUserActivity(auth.session.userId);
      res.json(activity.map(toCustomerCreditTransaction));
    } catch (error) {
      console.error("Error fetching credit activity:", error);
      res.status(500).json({ error: "Failed to fetch credit activity" });
    }
  });

  app.get("/api/payments/minimums", async (_req, res) => {
    if (!nowPaymentsService.isConfigured()) {
      return res.status(400).json({ error: "Payment gateway not configured" });
    }
    const currencies = PAYMENT_CURRENCIES.map(currency => currency.id);
    const results = await Promise.allSettled(
      currencies.map(currency => nowPaymentsService.getMinimumPaymentAmount(currency, "usd")),
    );
    const minimums = Object.fromEntries(currencies.map((currency, index) => {
      const result = results[index];
      return [
        currency,
        result.status === "fulfilled"
          ? {
              minimumUsd: Math.ceil(result.value.minimumFiatAmount * 100) / 100,
              minimumCrypto: result.value.minimumCryptoAmount,
            }
          : null,
      ];
    }));
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=240");
    res.json({ minimums });
  });

  app.get("/api/credit/topups", async (req, res) => {
    const auth = getRequestSession(req);
    if (!auth) return res.status(401).json({ error: "Not authenticated" });
    res.setHeader("Cache-Control", "private, no-store");
    try {
      res.json(await creditStorage.getUserTopups(auth.session.userId));
    } catch {
      res.status(500).json({ error: "Could not load top-up history" });
    }
  });

  app.post("/api/credit/topups", requireSameOriginBrowserMutation, paymentLimiter, async (req, res) => {
    const auth = getRequestSession(req);
    if (!auth) return res.status(401).json({ error: "Not authenticated" });
    try {
      if (!nowPaymentsService.isConfigured()) {
        return res.status(400).json({ error: "Payment gateway not configured" });
      }
      const input = z.object({
        amountCents: z.coerce.number().int().min(100).max(1_000_000),
        payCurrency: z.string().min(1).max(20),
      }).parse(req.body);
      const idempotencyKey = z.string().min(16).max(200)
        .parse(req.headers["x-idempotency-key"]);
      const user = await storage.getUser(auth.session.userId);
      if (!user || user.banned === 1) {
        return res.status(403).json({ error: "Account is not eligible for top-ups" });
      }
      // Keep the shop's $1 floor above, but let payment creation enforce the
      // merchant's actual provider minimum. Same-coin estimates may describe
      // a different payout pair than this merchant uses.
      const visitor = visitorTracking(req, user.role);
      const identity = { ip: visitor.ipAddress, userId: user.id, email: user.email, role: user.role };
      const attempt = await createCheckoutAttempt(identity, tx => creditStorage.createTopup({
        ...visitor,
        userId: user.id,
        userEmail: user.email,
        amountCents: input.amountCents,
        payCurrency: input.payCurrency.toLowerCase(),
        idempotencyKey,
      }, tx), result => result.replayed);
      if (!attempt) return res.status(403).json({ error: "Please try again later." });
      void notifyTelegramSecurityBlock(attempt.alerts, identity);
      const creation = attempt.value;
      const topup = creation.topup;
      if (creation.replayed) {
        return res.json({
          topup: customerTopup(topup),
          payment: topup.paymentId ? {
            payment_id: topup.paymentId,
            payment_status: topup.gatewayStatus || topup.status,
            pay_address: topup.payAddress,
            pay_amount: topup.payAmount,
            pay_currency: topup.payCurrency,
            price_amount: topup.amountCents / 100,
            price_currency: "usd",
            order_id: `CREDIT-${topup.id}`,
          } : null,
        });
      }
      const domain = process.env.REPLIT_DOMAINS || process.env.REPLIT_DEV_DOMAIN;
      const ipnCallbackUrl = domain ? `https://${domain}/api/payments/ipn` : undefined;
      try {
        const payment = await nowPaymentsService.createPayment({
          price_amount: input.amountCents / 100,
          price_currency: "usd",
          pay_currency: input.payCurrency.toLowerCase(),
          order_id: `CREDIT-${topup.id}`,
          order_description: "Account credit top-up",
          ipn_callback_url: ipnCallbackUrl,
        });
        const attached = await creditStorage.attachTopupPayment(topup.id, {
          paymentId: payment.payment_id.toString(),
          payAddress: payment.pay_address,
          payAmount: payment.pay_amount,
          gatewayStatus: payment.payment_status,
        });
        if (!attached) throw new Error("Top-up payment could not be attached");
        await releaseConfirmedTopup(attached);
        void processCreditTelegramNotifications().catch(error =>
          console.error("Credit Telegram notification processing failed:", error),
        );
        return res.status(201).json({
          topup: customerTopup(attached),
          payment: { ...payment, price_amount: input.amountCents / 100 },
        });
      } catch (error: any) {
        await creditStorage.failTopupCreation(topup.id, error?.message || "Payment creation failed");
        void processCreditTelegramNotifications().catch(notificationError =>
          console.error("Credit Telegram notification processing failed:", notificationError),
        );
        throw error;
      }
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Invalid top-up" });
      }
      if (/minimum|minimal/i.test(error?.message || "")) {
        return res.status(400).json({
          error: `This payment provider requires a larger minimum for ${String(req.body.payCurrency || "").toUpperCase()}. Please try a larger amount.`,
        });
      }
      console.error("Error creating credit top-up:", error);
      res.status(500).json({ error: error?.message || "Failed to create credit top-up" });
    }
  });

  app.get("/api/credit/topups/:id", async (req, res) => {
    const auth = getRequestSession(req);
    if (!auth) return res.status(401).json({ error: "Not authenticated" });
    try {
      let topup = await creditStorage.getTopup(req.params.id);
      if (!topup || topup.userId !== auth.session.userId) {
        return res.status(404).json({ error: "Top-up not found" });
      }
      if (topup.status === "pending" && topup.paymentId && nowPaymentsService.isConfigured()) {
        try {
          const payment = await nowPaymentsService.getPaymentStatus(topup.paymentId);
          const result = await reconcileTopup(topup.id, {
            paymentId: payment.payment_id.toString(),
            status: payment.payment_status,
            priceAmount: payment.price_amount,
            priceCurrency: payment.price_currency,
            payCurrency: payment.pay_currency,
          });
          topup = result.topup;
          void processCreditTelegramNotifications().catch(error =>
            console.error("Credit Telegram notification processing failed:", error),
          );
          if (result.transaction) {
            broadcastCreditUpdate(result.transaction);
            void processCreditNotifications().catch(error =>
              console.error("Credit notification processing failed:", error),
            );
          }
        } catch (error) {
          console.error(`Top-up status refresh failed for ${topup.id}:`, error);
        }
      }
      res.json(customerTopup(topup));
    } catch (error) {
      console.error("Error fetching credit top-up:", error);
      res.status(500).json({ error: "Failed to fetch credit top-up" });
    }
  });

  app.get("/api/admin/credit-transactions", requireAdmin, async (_req, res) => {
    try {
      res.json(await creditStorage.getAllTransactions());
    } catch (error) {
      console.error("Error fetching credit transactions:", error);
      res.status(500).json({ error: "Failed to fetch credit transactions" });
    }
  });

  app.get("/api/admin/credit-topups", requireAdmin, async (_req, res) => {
    try {
      res.json(await creditStorage.getAllTopupActivity());
    } catch (error) {
      console.error("Error fetching credit top-up activity:", error);
      res.status(500).json({ error: "Failed to fetch credit top-up activity" });
    }
  });

  app.post("/api/admin/users/:userId/credit", requireAdmin, async (req, res) => {
    const auth = getRequestSession(req)!;
    try {
      const input = z.object({
        amountDollars: z.string().trim()
          .regex(/^[+-]?(?:\$?(?:\d+(?:\.\d{1,2})?|\.\d{1,2}))$/, "Enter a dollar amount with up to two decimal places"),
        reason: z.string().trim().min(3).max(500),
      }).parse(req.body);
      const amountText = input.amountDollars.replace(/^([+-])\$/, "$1");
      const negative = amountText.startsWith("-");
      const unsigned = amountText.replace(/^[+-]/, "").replace(/^\$/, "");
      const [wholePart, fractionPart = ""] = unsigned.split(".");
      const amountCents = (negative ? -1 : 1) * (Number(wholePart || "0") * 100 + Number(fractionPart.padEnd(2, "0")));
      if (!Number.isSafeInteger(amountCents) || amountCents === 0 || amountCents < -1_000_000 || amountCents > 1_000_000) {
        return res.status(400).json({ error: "Amount must be between -$10,000.00 and $10,000.00 and cannot be zero" });
      }
      const idempotencyKey = z.string().min(16).max(200)
        .parse(req.headers["x-idempotency-key"]);
      const result = await creditStorage.adjustCredit({
        userId: req.params.userId,
        amountCents,
        reason: input.reason,
        actorUserId: auth.session.userId,
        actorEmail: auth.session.email,
        idempotencyKey,
      });
      broadcastCreditUpdate(result.transaction);
      void processCreditNotifications().catch(error =>
        console.error("Credit notification processing failed:", error),
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Invalid adjustment" });
      }
      if (error instanceof InsufficientCreditError) {
        return res.status(409).json({
          error: error.message,
          balanceCents: error.balanceCents,
          requiredCents: error.requiredCents,
        });
      }
      if (error instanceof CreditOperationError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error("Error adjusting account credit:", error);
      res.status(500).json({ error: "Failed to adjust account credit" });
    }
  });

  app.post("/api/admin/orders/:orderId/refund-credit", requireAdmin, async (req, res) => {
    const auth = getRequestSession(req)!;
    try {
      const input = z.object({
        reason: z.string().trim().min(3).max(500),
      }).parse(req.body);
      const result = await creditStorage.refundOrderToCredit({
        orderId: req.params.orderId,
        reason: input.reason,
        actorUserId: auth.session.userId,
        actorEmail: auth.session.email,
      });
      broadcastOrderUpdate("order_updated", result.order);
      broadcastCreditUpdate(result.transaction);
      void processCreditNotifications().catch(error =>
        console.error("Credit notification processing failed:", error),
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Invalid refund" });
      }
      if (error instanceof CreditOperationError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error("Error refunding order to credit:", error);
      res.status(500).json({ error: "Failed to refund order" });
    }
  });

  // Create payment
  app.post("/api/payments/create", requireSameOriginBrowserMutation, paymentLimiter, async (req, res) => {
    try {
      const request = z.object({
        currency: z.string().min(1).max(20),
        // Order IDs are generated by the checkout UI. Keep the accepted
        // production shapes narrow so callers cannot inject arbitrary
        // test/mass-order identifiers into payment and Telegram records.
        orderId: z.string().min(1).max(100).refine(value => {
          const productionId = /^ORDER-(?:\d{10,}-[a-z0-9]{5,}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
          const nonProductionId = /^ORDER-[A-Za-z0-9_-]{8,}$/;
          const testId = /^checkout-test-order-[0-9a-f-]{20,}$/i;
          return productionId.test(value) || (process.env.NODE_ENV !== "production" && (nonProductionId.test(value) || testId.test(value)));
        }, "Invalid order ID"),
        email: z.string().email().max(320),
        productId: z.string().optional(),
        quantity: z.coerce.number().int().min(1).max(100).optional(),
        items: z.unknown().optional(),
        paymentMethod: z.enum(["crypto", "credit"]).optional().default("crypto"),
      }).parse(req.body);
      if (isSuspiciousCheckoutEmail(request.email)) {
        return res.status(400).json({ error: "Please use a valid customer email address" });
      }
      const { currency, orderId, email, productId, quantity, items, paymentMethod } = request;
      const auth = getRequestSession(req);
      const requestVisitor = visitorTracking(req, auth?.session.role);
      const attemptIdentity = { ip: requestVisitor.ipAddress, userId: auth?.session.userId, email: auth?.session.email || email, role: auth?.session.role };
      if (await findBlock(attemptIdentity)) return res.status(403).json({ error: "Ordering is temporarily unavailable for this network or account" });

      const requestedItems = checkoutItemsSchema.parse(
        Array.isArray(items) && items.length > 0
          ? items
          : [{ productId, quantity: quantity || 1 }],
      );
      const quantitiesByProduct = new Map<string, number>();
      requestedItems.forEach(item => {
        quantitiesByProduct.set(item.productId, (quantitiesByProduct.get(item.productId) || 0) + item.quantity);
      });

      const checkoutLines: { product: Product; quantity: number; displayName: string }[] = [];
      for (const [requestedProductId, requestedQuantity] of quantitiesByProduct) {
        if (requestedQuantity > 100) {
          return res.status(400).json({ error: "Maximum quantity per product is 100" });
        }
        const product = await storage.getProduct(requestedProductId);
        if (!product || product.enabled !== 1) {
          return res.status(400).json({ error: "A product in your cart is no longer available" });
        }
        // Provider-managed stock may be stale between scheduled syncs; live
        // availability is checked below before the payment is created.
        if (!isManagedProviderProduct(product) && product.stock < requestedQuantity) {
          return res.status(400).json({ error: `Only ${product.stock} units of ${product.name} are available` });
        }
        checkoutLines.push({
          product,
          quantity: requestedQuantity,
          displayName: product.parentId && product.category?.trim()
            ? `${product.name} - ${product.category.trim()}`
            : product.name,
        });
      }

      const hasManagedItems = checkoutLines.some(line => isManagedProviderProduct(line.product));
      if (hasManagedItems) {
        if (!checkoutLines.every(line => isManagedProviderProduct(line.product)) || new Set(checkoutLines.map(line => line.product.fulfillmentProvider)).size > 1) {
          return res.status(400).json({ error: "Provider products must be purchased separately" });
        }
        try {
          const provider = checkoutLines[0].product.fulfillmentProvider;
          const [balance, packages] = provider === "vietcod"
            ? await Promise.all([getVietcodBalance(), getVietcodCatalog()])
            : await Promise.all([getMiraiBalance(), getMiraiPackages()]);
          const vndPerUsd = provider === "vietcod" ? await getVietcodUsdRate() : 26000;
          const packageList: any[] = provider === "vietcod" ? (packages as any).packages : packages as any;
          let providerCost = 0;
          for (const line of checkoutLines) {
            if (provider === "vietcod" && line.quantity !== 1) {
              return res.status(400).json({ error: "This package can only be purchased one key at a time" });
            }
            const pkg = packageList.find(item => item.code === line.product.providerPackageCode);
            let available = 0;
            if (provider === "vietcod") {
              if (!pkg) return res.status(400).json({ error: "A provider package is no longer available" });
              const quote = await quoteVietcodPackage({ packageCode: line.product.providerPackageCode!, quantity: line.quantity });
              available = quote.sufficientBalance === false || quote.inStock === false ? 0 : vietcodPackageStock((balance as any).balanceVnd, pkg, vndPerUsd);
              providerCost += Number(quote.priceVnd || pkg.priceVnd || 0) * line.quantity;
            } else {
              available = pkg ? miraiPackageStock((balance as any).balance_vnd, pkg) : 0;
            }
            const updated = await storage.updateProduct(line.product.id, {
              stock: available,
              providerAvailable: available > 0 ? 1 : 0,
            });
            if (updated) broadcastProductUpdate("product_updated", updated);
            if (available < line.quantity) {
              return res.status(400).json({ error: "A product in your cart is no longer available" });
            }
          }
          if (provider === "vietcod" && providerCost > Number((balance as any).balanceVnd || 0)) {
            return res.status(400).json({ error: "This product is temporarily unavailable" });
          }
        } catch (error) {
          console.error("Provider availability check failed:", error);
          return res.status(503).json({ error: "This product is temporarily unavailable" });
        }
      }

      const authoritativeAmount = Math.round(
        checkoutLines.reduce((total, line) => total + line.product.price * line.quantity, 0) * 100,
      ) / 100;
      if (authoritativeAmount <= 0) {
        return res.status(400).json({ error: "Invalid cart total" });
      }
      const totalQuantity = checkoutLines.reduce((total, line) => total + line.quantity, 0);
      const orderProductName = checkoutLines.length === 1
        ? checkoutLines[0].displayName
        : `${checkoutLines.length} products`;

      if (paymentMethod === "credit") {
        if (!auth) {
          return res.status(401).json({ error: "Sign in to pay with account credit" });
        }
        const idempotencyKey = z.string().min(16).max(200)
          .parse(req.headers["x-idempotency-key"]);
        const purchase = await creditStorage.purchaseWithCredit({
          visitor: visitorTracking(req, auth.session.role),
          orderId,
          userId: auth.session.userId,
          lines: Array.from(quantitiesByProduct).map(([lineProductId, lineQuantity]) => ({
            productId: lineProductId,
            quantity: lineQuantity,
          })),
          idempotencyKey,
        });
        broadcastOrderUpdate("order_created", purchase.order);
        broadcastCreditUpdate(purchase.transaction);
        for (const updatedProductId of purchase.productIds) {
          const updatedProduct = await storage.getProduct(updatedProductId);
          if (updatedProduct) broadcastProductUpdate("product_updated", updatedProduct);
        }
        notifyTelegramOrder(purchase.order, false);
        void processCreditNotifications().catch(error =>
          console.error("Credit notification processing failed:", error),
        );
        const fulfilledOrder = await fulfillCompletedOrder(purchase.order.orderId);
        await clearAutomaticBlocksForOrder(purchase.order);
        return res.json({
          creditPayment: true,
          payment_status: "finished",
          payment_id: purchase.order.paymentId,
          order: toCustomerOrder(fulfilledOrder || purchase.order),
        });
      }

      if (!nowPaymentsService.isConfigured()) {
        return res.status(400).json({ error: "Payment gateway not configured" });
      }

      // Product orders may cost as little as one cent. NOWPayments creation
      // enforces the actual network/payout minimum; an indicative same-coin
      // minimum must not reject an otherwise valid payment in advance.

      const checkoutEmail = auth ? auth.session.email : email;
      const signingKey = await getApplicationSigningKey("payment-access");

      const attempt = await createCheckoutAttempt(attemptIdentity, tx => storage.createOrderWithItems({
        orderId,
        userId: auth?.session.userId,
        productId: checkoutLines[0].product.id,
        productName: orderProductName,
        quantity: totalQuantity,
        totalAmount: authoritativeAmount,
        status: "creating",
        email: checkoutEmail,
        ...requestVisitor,
        createdAt: new Date().toISOString(),
        paymentMethod: "crypto",
      }, checkoutLines.map(line => ({
        orderId,
        productId: line.product.id,
        productName: line.displayName,
        quantity: line.quantity,
        unitPrice: line.product.price,
        providerExternalOrderId: isManagedProviderProduct(line.product) ? `${orderId}-${line.product.id}` : null,
        providerIdempotencyKey: isManagedProviderProduct(line.product)
          ? (line.product.fulfillmentProvider === "vietcod" ? newVietcodIdempotencyKey(`${orderId}-${line.product.id}`) : newProviderIdempotencyKey())
          : null,
        providerPackageCode: isManagedProviderProduct(line.product) ? line.product.providerPackageCode : null,
      })), tx));
      if (!attempt) return res.status(403).json({ error: "Please try again later." });
      void notifyTelegramSecurityBlock(attempt.alerts, attemptIdentity);

      // Construct IPN callback URL using REPLIT_DOMAINS
      const domain = process.env.REPLIT_DOMAINS || process.env.REPLIT_DEV_DOMAIN;
      const ipnCallbackUrl = domain ? `https://${domain}/api/payments/ipn` : undefined;

      let payment;
      try {
        payment = await nowPaymentsService.createPayment({
          price_amount: authoritativeAmount,
          price_currency: "usd",
          pay_currency: currency.toLowerCase(),
          order_id: orderId,
          order_description: `Purchase: ${orderProductName}`,
          ipn_callback_url: ipnCallbackUrl,
        });
      } catch (error) {
        const failedOrder = await storage.updateOrderByOrderId(orderId, { status: "failed" });
        if (failedOrder) notifyTelegramOrder(failedOrder, true);
        throw error;
      }

      const newOrder = await storage.attachPaymentToOrder(orderId, {
        paymentId: payment.payment_id?.toString(),
        payAddress: payment.pay_address,
        payCurrency: payment.pay_currency,
        payAmount: payment.pay_amount,
      });
      if (!newOrder) throw new Error("Order could not be finalized");

      // Broadcast order creation to admin subscribers
      broadcastOrderUpdate("order_created", newOrder);
      
      // Send Telegram notification for new order
      notifyTelegramOrder(newOrder, false);

      res.json({ ...toCustomerPaymentStatus(payment as any), price_amount: authoritativeAmount,
        ...(!auth && newOrder.paymentId ? { paymentAccessToken: createPaymentAccessToken(newOrder.paymentId, signingKey) } : {}),
      });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0]?.message || "Invalid cart" });
      }
      console.error("Error creating payment:", error);
      res.status(500).json({ error: error.message || "Failed to create payment" });
    }
  });

  // Get payment status
  app.get("/api/payments/:paymentId/status", async (req, res) => {
    try {
      const order = await storage.getOrderByPaymentId(req.params.paymentId);
      if (!order || !await canAccessOrder(order, getRequestSession(req)?.session, req.get("x-payment-access-token"))) {
        return res.status(404).json({ error: "Payment not found" });
      }
      if (!nowPaymentsService.isConfigured()) {
        return res.status(400).json({ error: "Payment gateway not configured" });
      }

      const status = await nowPaymentsService.getPaymentStatus(req.params.paymentId);
      res.json(toCustomerPaymentStatus(status as any));
    } catch (error: any) {
      console.error("Error fetching payment status:", error);
      res.status(500).json({ error: error.message || "Failed to fetch payment status" });
    }
  });

  // IPN callback endpoint for NOWPayments webhooks
  app.post("/api/payments/ipn", async (req, res) => {
    try {
      const signature = req.headers["x-nowpayments-sig"] as string;
      
      if (!signature) {
        return res.status(400).json({ error: "Missing signature" });
      }

      const rawBody = JSON.stringify(req.body);
      
      if (!nowPaymentsService.verifyIpnSignature(rawBody, signature)) {
        return res.status(400).json({ error: "Invalid signature" });
      }

      const { payment_id, payment_status, order_id } = req.body;

      // Update order status based on payment status
      if (order_id) {
        if (typeof order_id === "string" && order_id.startsWith("CREDIT-")) {
          const topupId = order_id.slice("CREDIT-".length);
          const result = await reconcileTopup(topupId, {
            paymentId: payment_id?.toString() || "",
            status: payment_status,
            priceAmount: typeof req.body.price_amount === "number" ? req.body.price_amount : undefined,
            priceCurrency: req.body.price_currency,
            payCurrency: req.body.pay_currency,
          });
          void processCreditTelegramNotifications().catch(error =>
            console.error("Credit Telegram notification processing failed:", error),
          );
          if (result.transaction) {
            broadcastCreditUpdate(result.transaction);
            void processCreditNotifications().catch(error =>
              console.error("Credit notification processing failed:", error),
            );
          }
        } else {
        const order = await storage.getOrderByOrderId(order_id);
        if (!order || !order.paymentId) return res.status(404).json({ error: "Payment not found" });
        await applyOrderGatewayStatus(order, req.body);
        }
      }

      // Broadcast to WebSocket subscribers
      if (payment_id && order_id) {
        broadcastPaymentStatus(payment_id.toString(), req.body);
      }

      res.json({ success: true });
    } catch (error) {
      console.error("Error processing IPN:", error);
      res.status(500).json({ error: "Failed to process IPN" });
    }
  });

  // Email Template endpoints
  app.get("/api/email-templates", requireAdmin, async (req, res) => {
    try {
      const templates = await storage.getAllEmailTemplates();
      res.json(templates);
    } catch (error) {
      console.error("Error fetching email templates:", error);
      res.status(500).json({ error: "Failed to fetch email templates" });
    }
  });

  app.get("/api/email-templates/:id", requireAdmin, async (req, res) => {
    try {
      const template = await storage.getEmailTemplate(req.params.id);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }
      res.json(template);
    } catch (error) {
      console.error("Error fetching email template:", error);
      res.status(500).json({ error: "Failed to fetch email template" });
    }
  });

  app.post("/api/email-templates", requireAdmin, async (req, res) => {
    try {
      const validatedData = insertEmailTemplateSchema.parse(req.body);
      const template = await storage.createEmailTemplate(validatedData);
      res.status(201).json(template);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      console.error("Error creating email template:", error);
      res.status(500).json({ error: "Failed to create email template" });
    }
  });

  app.patch("/api/email-templates/:id", requireAdmin, async (req, res) => {
    try {
      const validatedData = insertEmailTemplateSchema.partial().parse(req.body);
      const template = await storage.updateEmailTemplate(req.params.id, validatedData);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }
      res.json(template);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      console.error("Error updating email template:", error);
      res.status(500).json({ error: "Failed to update email template" });
    }
  });

  app.delete("/api/email-templates/:id", requireAdmin, async (req, res) => {
    try {
      const deleted = await storage.deleteEmailTemplate(req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: "Template not found" });
      }
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting email template:", error);
      res.status(500).json({ error: "Failed to delete email template" });
    }
  });

  // Preview email template with sample data
  app.post("/api/email-templates/:id/preview", requireAdmin, async (req, res) => {
    try {
      const template = await storage.getEmailTemplate(req.params.id);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }

      const themeColors = await getThemeColors();
      const shopName = await storage.getSetting("shop_name") || "Store";

      const sampleData: Record<string, string> = {
        orderId: "ORD-123456",
        productName: "Sample Product",
        totalAmount: "49.99",
        stockItem: "sample@example.com:password123",
        shopName,
        themeColor: themeColors.hex,
        themeRgba: themeColors.rgba02,
      };

      let previewHtml = template.htmlContent;
      let previewSubject = template.subject;
      
      for (const [key, value] of Object.entries(sampleData)) {
        previewHtml = previewHtml.replace(new RegExp(`{{${key}}}`, "g"), value);
        previewSubject = previewSubject.replace(new RegExp(`{{${key}}}`, "g"), value);
      }

      res.json({ subject: previewSubject, html: previewHtml });
    } catch (error) {
      console.error("Error previewing email template:", error);
      res.status(500).json({ error: "Failed to preview email template" });
    }
  });

  // Email settings endpoint
  app.get("/api/settings/email", async (req, res) => {
    try {
      res.json({
        configured: emailService.isConfigured(),
      });
    } catch (error) {
      console.error("Error fetching email settings:", error);
      res.status(500).json({ error: "Failed to fetch email settings" });
    }
  });

  // SMTP settings endpoints
  app.get("/api/settings/smtp", requireAdmin, async (req, res) => {
    try {
      const config = emailService.getConfig();
      res.json(config);
    } catch (error) {
      console.error("Error fetching SMTP settings:", error);
      res.status(500).json({ error: "Failed to fetch SMTP settings" });
    }
  });

  app.post("/api/settings/smtp", requireAdmin, async (req, res) => {
    try {
      const { host, port, secure, user, password, fromEmail, fromName } = req.body;

      // Save to database
      if (host !== undefined) await storage.setSetting("smtp_host", host);
      if (port !== undefined) await storage.setSetting("smtp_port", port.toString());
      if (secure !== undefined) await storage.setSetting("smtp_secure", secure.toString());
      if (user !== undefined) await storage.setSetting("smtp_user", user);
      if (password !== undefined && password !== "") await storage.setSetting("smtp_password", password);
      if (fromEmail !== undefined) await storage.setSetting("smtp_from_email", fromEmail);
      if (fromName !== undefined) await storage.setSetting("smtp_from_name", fromName);

      // Update the email service config
      emailService.updateConfig({
        host,
        port: port || 587,
        secure: secure || false,
        user,
        password: password || (await storage.getSetting("smtp_password")) || undefined,
        fromEmail,
        fromName,
      });

      res.json({ success: true });
    } catch (error) {
      console.error("Error saving SMTP settings:", error);
      res.status(500).json({ error: "Failed to save SMTP settings" });
    }
  });

  app.post("/api/settings/smtp/test", requireAdmin, async (req, res) => {
    try {
      const result = await emailService.testConnection();
      if (result.success) {
        res.json({ success: true });
      } else {
        res.status(400).json({ error: result.error || "Connection test failed" });
      }
    } catch (error: any) {
      console.error("Error testing SMTP connection:", error);
      res.status(500).json({ error: error.message || "Failed to test SMTP connection" });
    }
  });

  // BuyBit product-update campaigns. A campaign is always drafted first,
  // recipients are explicitly prepared, and delivery happens in the durable
  // background worker above rather than inside this request.
  app.get("/api/admin/marketing/campaigns", requireAdmin, async (_req, res) => {
    try {
      const campaigns = await db.select().from(marketingCampaigns).orderBy(desc(marketingCampaigns.updatedAt));
      res.json(campaigns);
    } catch (error) {
      console.error("Error fetching marketing campaigns:", error);
      res.status(500).json({ error: "Failed to fetch marketing campaigns" });
    }
  });

  app.get("/api/admin/marketing/campaigns/:id", requireAdmin, async (req, res) => {
    try {
      const [campaign] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, req.params.id));
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
      res.json(campaign);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch campaign" });
    }
  });

  app.delete("/api/admin/marketing/campaigns/:id", requireAdmin, async (req, res) => {
    try {
      await deleteMarketingCampaign(req.params.id);
      res.json({ success: true });
    } catch (error) {
      res.status(error instanceof MarketingActionError ? error.status : 500).json({ error: error instanceof MarketingActionError ? error.message : "Failed to delete campaign" });
    }
  });

  app.get("/api/admin/marketing/campaigns/:id/recipients", requireAdmin, async (req, res) => {
    try {
      const page = z.coerce.number().int().min(1).max(1_000_000).default(1).parse(req.query.page);
      const limit = z.coerce.number().int().min(1).max(50).default(10).parse(req.query.limit);
      const [campaign] = await db.select({ id: marketingCampaigns.id }).from(marketingCampaigns).where(eq(marketingCampaigns.id, req.params.id));
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
      const condition = and(eq(marketingRecipients.campaignId, campaign.id), sql`${marketingRecipients.status} <> 'removed'`);
      const [count] = await db.select({ count: sql<number>`count(*)::int` }).from(marketingRecipients).where(condition);
      const total = Number(count.count);
      const currentPage = Math.min(page, Math.max(1, Math.ceil(total / limit)));
      const rows = await db.select().from(marketingRecipients).where(condition).orderBy(asc(marketingRecipients.createdAt), asc(marketingRecipients.id)).limit(limit).offset((currentPage - 1) * limit);
      res.json({ rows, total, page: currentPage, limit });
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 500).json({ error: error instanceof z.ZodError ? "Invalid recipient pagination" : "Failed to fetch campaign recipients" });
    }
  });

  app.post("/api/admin/marketing/campaigns/:id/recipients", requireAdmin, async (req, res) => {
    try {
      const email = z.string().trim().email("Enter a valid email address").max(254).parse(req.body?.email);
      const recipient = await saveMarketingRecipient(req.params.id, email);
      res.status(201).json(recipient);
    } catch (error) {
      res.status(error instanceof MarketingActionError ? error.status : error instanceof z.ZodError ? 400 : 500).json({ error: error instanceof MarketingActionError ? error.message : error instanceof z.ZodError ? "Enter a valid email address" : "Failed to add recipient" });
    }
  });

  app.patch("/api/admin/marketing/campaigns/:id/recipients/:recipientId", requireAdmin, async (req, res) => {
    try {
      const email = z.string().trim().email("Enter a valid email address").max(254).parse(req.body?.email);
      res.json(await saveMarketingRecipient(req.params.id, email, req.params.recipientId));
    } catch (error) {
      res.status(error instanceof MarketingActionError ? error.status : error instanceof z.ZodError ? 400 : 500).json({ error: error instanceof MarketingActionError ? error.message : error instanceof z.ZodError ? "Enter a valid email address" : "Failed to update recipient" });
    }
  });

  app.delete("/api/admin/marketing/campaigns/:id/recipients/:recipientId", requireAdmin, async (req, res) => {
    try {
      await removeMarketingRecipient(req.params.id, req.params.recipientId);
      res.json({ success: true });
    } catch (error) {
      res.status(error instanceof MarketingActionError ? error.status : 500).json({ error: error instanceof MarketingActionError ? error.message : "Failed to remove recipient" });
    }
  });

  app.post("/api/admin/marketing/campaigns", requireAdmin, async (req, res) => {
    try {
      const input = marketingCampaignInputSchema.parse({
        ...req.body,
        htmlContent: sanitizeMarketingHtml(String(req.body?.htmlContent || "")),
      });
      const productIds = [...new Set(input.productIds)];
      if (productIds.length) {
        const selected = await db.select().from(products).where(inArray(products.id, productIds));
        if (selected.length !== productIds.length) return res.status(400).json({ error: "One or more selected products no longer exist" });
        if (selected.some(product => product.enabled !== 1 || (["mirai", "vietcod"].includes(String(product.fulfillmentProvider)) && product.providerAvailable === 0))) {
          return res.status(400).json({ error: "Only enabled and currently available products can be promoted" });
        }
      }
      const auth = getRequestSession(req);
      const [campaign] = await db.insert(marketingCampaigns).values({
        name: input.name,
        subject: input.subject,
        htmlContent: input.htmlContent,
        productIds: JSON.stringify(productIds),
        targetStatuses: JSON.stringify(input.targetStatuses),
        sendDelaySeconds: input.sendDelaySeconds,
        dailyLimit: input.dailyLimit,
        consentAcknowledged: input.consentAcknowledged ? 1 : 0,
        createdBy: auth?.session.userId,
        createdByEmail: auth?.session.email,
        status: "draft",
      }).returning();
      res.status(201).json(campaign);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors[0]?.message || "Invalid campaign" });
      console.error("Error creating marketing campaign:", error);
      res.status(500).json({ error: "Failed to create marketing campaign" });
    }
  });

  app.patch("/api/admin/marketing/campaigns/:id", requireAdmin, async (req, res) => {
    try {
      const input = marketingCampaignInputSchema.partial().parse({
        ...req.body,
        ...(req.body?.htmlContent !== undefined ? { htmlContent: sanitizeMarketingHtml(String(req.body.htmlContent)) } : {}),
      });
      const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
      for (const key of ["name", "subject", "htmlContent", "sendDelaySeconds", "dailyLimit"] as const) {
        if (input[key] !== undefined) updates[key] = input[key];
      }
      if (input.productIds) {
        const productIds = [...new Set(input.productIds)];
        if (productIds.length) {
          const selected = await db.select().from(products).where(inArray(products.id, productIds));
          if (selected.length !== productIds.length || selected.some(product => product.enabled !== 1 || (["mirai", "vietcod"].includes(String(product.fulfillmentProvider)) && product.providerAvailable === 0))) return res.status(400).json({ error: "Only enabled and currently available products can be promoted" });
        }
        updates.productIds = JSON.stringify(productIds);
      }
      if (input.targetStatuses) updates.targetStatuses = JSON.stringify(input.targetStatuses);
      if (input.consentAcknowledged !== undefined) updates.consentAcknowledged = input.consentAcknowledged ? 1 : 0;
      const updated = await db.transaction(async tx => {
        const [existing] = await tx.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, req.params.id)).for("update");
        if (!existing) throw new MarketingActionError("Campaign not found", 404);
        if (existing.status !== "draft") throw new MarketingActionError("Only draft content can be edited. Use Recipients to adjust a prepared or paused audience.", 409);
        const [saved] = await tx.update(marketingCampaigns).set(updates as any).where(eq(marketingCampaigns.id, req.params.id)).returning();
        return saved;
      });
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors[0]?.message || "Invalid campaign" });
      res.status(error instanceof MarketingActionError ? error.status : 500).json({ error: error instanceof MarketingActionError ? error.message : "Failed to update marketing campaign" });
    }
  });

  app.post("/api/admin/marketing/campaigns/:id/prepare-recipients", requireAdmin, async (req, res) => {
    try {
      const [campaign] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, req.params.id));
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
      if (!["draft", "prepared", "paused"].includes(campaign.status)) return res.status(409).json({ error: "Pause the campaign before rebuilding recipients" });
      const count = await prepareMarketingRecipients(campaign);
      const [updated] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, campaign.id));
      res.json({ campaign: updated, recipientCount: count });
    } catch (error: any) {
      res.status(error instanceof MarketingActionError ? error.status : 400).json({ error: error?.message || "Could not prepare recipients" });
    }
  });

  app.post("/api/admin/marketing/campaigns/:id/preview", requireAdmin, async (req, res) => {
    try {
      const [campaign] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, req.params.id));
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
      if (!await ensureMarketingOrigin(req)) return res.status(400).json({ error: "Configure PUBLIC_APP_ORIGIN or use the campaign from your HTTPS domain before previewing" });
      const rendered = await renderMarketingEmail(campaign, "customer@example.com");
      res.json(rendered);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Could not render campaign preview" });
    }
  });

  app.post("/api/admin/marketing/campaigns/:id/test", requireAdmin, async (req, res) => {
    try {
      if (!emailService.isConfigured()) return res.status(400).json({ error: "SMTP is not configured" });
      const auth = getRequestSession(req);
      if (!auth?.session.email) return res.status(401).json({ error: "Admin session email is unavailable" });
      const [campaign] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, req.params.id));
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
      if (!await ensureMarketingOrigin(req)) return res.status(400).json({ error: "Configure PUBLIC_APP_ORIGIN or use the campaign from your HTTPS domain before testing" });
      const rendered = await renderMarketingEmail(campaign, auth.session.email);
      const result = await emailService.sendEmail({ to: auth.session.email, subject: `[TEST] ${rendered.subject}`, html: rendered.html, messageId: `<marketing-test-${campaign.id}-${Date.now()}@buybit.local>` });
      if (!result.success) return res.status(400).json({ error: result.error || "Test email failed" });
      res.json({ success: true, sentTo: auth.session.email });
    } catch (error: any) {
      res.status(500).json({ error: error?.message || "Could not send test email" });
    }
  });

  for (const action of ["start", "resume", "pause", "cancel"] as const) {
    app.post(`/api/admin/marketing/campaigns/:id/${action}`, requireAdmin, async (req, res) => {
      try {
        if ((action === "start" || action === "resume") && !await ensureMarketingOrigin(req)) return res.status(400).json({ error: "Configure PUBLIC_APP_ORIGIN to an HTTPS public site before sending" });
        res.json(await transitionMarketingCampaign(req.params.id, action));
      } catch (error) {
        res.status(error instanceof MarketingActionError ? error.status : 500).json({ error: error instanceof MarketingActionError ? error.message : "Could not update campaign status" });
      }
    });
  }

  app.get("/api/marketing/unsubscribe", async (req, res) => {
    const email = typeof req.query.token === "string" ? await emailFromUnsubscribeToken(req.query.token) : null;
    if (!email) return res.status(400).type("html").send("<!doctype html><title>BuyBit</title><p>This unsubscribe link is invalid or expired.</p>");
    await db.insert(marketingUnsubscribes).values({ email }).onConflictDoNothing();
    await db.update(marketingRecipients).set({ status: "cancelled", leaseId: null, claimedAt: null }).where(and(eq(marketingRecipients.email, email), eq(marketingRecipients.status, "pending")));
    res.type("html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed | BuyBit</title><body style="font-family:system-ui;background:#f8fafc;color:#0f172a;padding:48px 20px;text-align:center"><h1>You are unsubscribed</h1><p>BuyBit will no longer send you product updates.</p></body>`);
  });
  const updateSubscribers = new Set<WebSocket>();
  let updateLock = false;

  const broadcastUpdateProgress = (progress: any) => {
    const message = JSON.stringify(progress);
    updateSubscribers.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    });
  };

  let memoryGithubUrl = "";
  let memoryRepoFingerprint = "";

  app.get("/api/admin/update/settings", requireAdmin, async (req, res) => {
    try {
      const currentCommit = await storage.getSetting("update_current_commit") || "";
      const lastChecked = await storage.getSetting("update_last_checked") || "";
      const lastUpdated = await storage.getSetting("update_last_updated") || "";

      res.json({ connected: !!memoryGithubUrl, repoDisplay: "", currentCommit, lastChecked, lastUpdated });
    } catch (error) {
      console.error("Error fetching update settings:", error);
      res.status(500).json({ error: "Failed to fetch update settings" });
    }
  });

  app.post("/api/admin/update/set-repo", requireAdmin, async (req, res) => {
    try {
      const { githubUrl } = req.body;
      if (!githubUrl) {
        return res.status(400).json({ error: "GitHub URL is required" });
      }

      const validation = await validateGitHubRepo(githubUrl);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      memoryGithubUrl = githubUrl.trim();
      memoryRepoFingerprint = validation.fingerprint!;
      res.json({ success: true, owner: validation.owner, repo: validation.repo, branch: validation.branch });
    } catch (error: any) {
      console.error("Error setting repo:", error);
      res.status(500).json({ error: error.message || "Failed to validate repository" });
    }
  });

  app.post("/api/admin/update/check", requireAdmin, async (req, res) => {
    try {
      if (!memoryGithubUrl) {
        return res.status(400).json({ error: "No GitHub repository configured. Please enter your repository URL first." });
      }

      const currentCommit = await storage.getSetting("update_current_commit") || "";
      const updateInfo = await checkForUpdates(memoryGithubUrl, currentCommit);

      await storage.setSetting("update_last_checked", new Date().toISOString());
      const { repoUrl: _stripped, ...safeInfo } = updateInfo;
      res.json(safeInfo);
    } catch (error: any) {
      console.error("Error checking for updates:", error);
      res.status(500).json({ error: error.message || "Failed to check for updates" });
    }
  });

  app.post("/api/admin/update/apply", requireAdmin, async (req, res) => {
    try {
      if (updateLock) {
        return res.status(409).json({ error: "An update is already in progress" });
      }

      if (!memoryGithubUrl) {
        return res.status(400).json({ error: "No GitHub repository configured" });
      }

      if (memoryRepoFingerprint) {
        const validation = await validateGitHubRepo(memoryGithubUrl);
        if (!validation.valid || !validation.fingerprint || validation.fingerprint !== memoryRepoFingerprint) {
          return res.status(403).json({ error: "Repository identity verification failed. The repo URL may have been tampered with. Please re-connect the repository." });
        }
      }

      updateLock = true;
      const jobId = `update_${Date.now()}`;
      res.json({ jobId, started: true });

      try {
        const result = await applyUpdate(memoryGithubUrl, jobId, broadcastUpdateProgress);

        if (result.success) {
          await storage.setSetting("update_current_commit", result.newCommit);
          await storage.setSetting("update_last_updated", new Date().toISOString());
          memoryGithubUrl = "";
          memoryRepoFingerprint = "";
        }
      } finally {
        updateLock = false;
      }
    } catch (error: any) {
      updateLock = false;
      console.error("Error applying update:", error);
      broadcastUpdateProgress({
        jobId: "update_error",
        type: "error",
        progress: 0,
        message: error.message || "Update failed",
      });
    }
  });

  app.get("/api/admin/update/progress", requireAdmin, async (req, res) => {
    const progress = getLatestProgress();
    if (progress) {
      res.json(progress);
    } else {
      res.json({ jobId: "", type: "idle", progress: 0, message: "" });
    }
  });

  app.post("/api/admin/update/progress/clear", requireAdmin, async (req, res) => {
    clearProgress();
    res.json({ success: true });
  });

  // Database backup subscribers
  const databaseSubscribers = new Set<WebSocket>();

  const broadcastDatabaseProgress = (progress: BackupProgress) => {
    const message = JSON.stringify(progress);
    databaseSubscribers.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    });
  };

  // Database settings endpoints
  app.get("/api/database/settings", requireAdmin, async (req, res) => {
    try {
      const encryptedToken = await storage.getSetting("telegram_bot_token");
      const telegramChannelId = await storage.getSetting("telegram_channel_id");
      const backupIntervalHours = await storage.getSetting("backup_interval_hours");
      const autoBackupEnabled = await storage.getSetting("auto_backup_enabled");

      const hasToken = encryptedToken && encryptedToken.length > 0;

      res.json({
        settings: {
          telegramBotToken: hasToken ? "********" : "",
          telegramChannelId: telegramChannelId || "",
          backupIntervalHours: parseInt(backupIntervalHours || "5"),
          autoBackupEnabled: autoBackupEnabled === "true",
          hasToken,
        },
      });
    } catch (error) {
      console.error("Error fetching database settings:", error);
      res.status(500).json({ error: "Failed to fetch database settings" });
    }
  });

  app.post("/api/database/settings", requireAdmin, async (req, res) => {
    try {
      const data = databaseBackupSettingsSchema.parse(req.body);

      if (data.telegramBotToken !== undefined && data.telegramBotToken !== "********") {
        const encryptedToken = data.telegramBotToken ? encryptToken(data.telegramBotToken) : "";
        await storage.setSetting("telegram_bot_token", encryptedToken);
      }
      if (data.telegramChannelId !== undefined) {
        await storage.setSetting("telegram_channel_id", data.telegramChannelId);
      }
      if (data.backupIntervalHours !== undefined) {
        await storage.setSetting("backup_interval_hours", data.backupIntervalHours.toString());
      }
      if (data.autoBackupEnabled !== undefined) {
        await storage.setSetting("auto_backup_enabled", data.autoBackupEnabled.toString());
        
        if (data.autoBackupEnabled && data.backupIntervalHours) {
          const encryptedToken = await storage.getSetting("telegram_bot_token");
          const channelId = await storage.getSetting("telegram_channel_id");
          
          if (encryptedToken && channelId) {
            const botToken = decryptToken(encryptedToken);
            scheduleAutoBackup(data.backupIntervalHours, async () => {
              const jobId = generateJobId();
              const exportData = await exportDatabase(jobId, broadcastDatabaseProgress);
              const jsonString = JSON.stringify(exportData, null, 2);
              const filename = `buybit-backup-${new Date().toISOString().split("T")[0]}.json`;
              await sendBackupToTelegram(botToken, channelId, jsonString, filename);
            });
          }
        } else {
          scheduleAutoBackup(0, async () => {});
        }
      }

      res.json({ success: true });
    } catch (error) {
      console.error("Error saving database settings:", error);
      res.status(500).json({ error: "Failed to save database settings" });
    }
  });

  app.post("/api/database/export", requireAdmin, async (req, res) => {
    try {
      const jobId = generateJobId();
      
      const exportData = await exportDatabase(jobId, broadcastDatabaseProgress);
      
      const jsonString = JSON.stringify(exportData, null, 2);
      
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename=buybit-backup-${new Date().toISOString().split("T")[0]}.json`);
      res.send(jsonString);
    } catch (error) {
      console.error("Error exporting database:", error);
      res.status(500).json({ error: "Failed to export database" });
    }
  });

  app.post("/api/database/import", requireAdmin, async (req, res) => {
    try {
      const jobId = generateJobId();
      const importData = req.body;

      if (!importData.version || !importData.tables) {
        return res.status(400).json({ error: "Invalid import file format" });
      }

      const result = await importDatabase(jobId, importData, broadcastDatabaseProgress);
      if (!result.success) {
        const diagnostic = result.errors?.length ? ` Details: ${result.errors.join(' | ')}` : '';
        return res.status(400).json({
          error: `${result.message}${diagnostic}`,
          message: result.message,
          details: result.details,
          errors: result.errors || [],
        });
      }
      
      // After import, reload settings into environment variables and services
      // This ensures NOWPayments, SMTP, Telegram settings are immediately active
      try {
        const apiKey = await storage.getSetting("nowpayments_api_key");
        const ipnSecret = await storage.getSetting("nowpayments_ipn_secret");
        const recaptchaSiteKey = await storage.getSetting("recaptcha_site_key");
        const recaptchaSecretKey = await storage.getSetting("recaptcha_secret_key");
        
        if (apiKey) {
          process.env.NOWPAYMENTS_API_KEY = apiKey;
          console.log("Reloaded NOWPayments API key after import");
        }
        if (ipnSecret) {
          process.env.NOWPAYMENTS_IPN_SECRET = ipnSecret;
          console.log("Reloaded NOWPayments IPN secret after import");
        }
        if (recaptchaSiteKey) {
          process.env.VITE_RECAPTCHA_SITE_KEY = recaptchaSiteKey;
        }
        if (recaptchaSecretKey) {
          process.env.RECAPTCHA_SECRET_KEY = recaptchaSecretKey;
        }

        // Reload SMTP settings
        const smtpHost = await storage.getSetting("smtp_host");
        const smtpPort = await storage.getSetting("smtp_port");
        const smtpSecure = await storage.getSetting("smtp_secure");
        const smtpUser = await storage.getSetting("smtp_user");
        const smtpPassword = await storage.getSetting("smtp_password");
        const smtpFromEmail = await storage.getSetting("smtp_from_email");
        const smtpFromName = await storage.getSetting("smtp_from_name");

        if (smtpHost && smtpUser && smtpPassword) {
          emailService.updateConfig({
            host: smtpHost,
            port: parseInt(smtpPort || "587"),
            secure: smtpSecure === "true",
            user: smtpUser,
            password: smtpPassword,
            fromEmail: smtpFromEmail || undefined,
            fromName: smtpFromName || undefined,
          });
          console.log("Reloaded SMTP settings after import");
        }
        
        console.log("Settings reloaded successfully after database import");
      } catch (settingsError) {
        console.error("Error reloading settings after import:", settingsError);
        // Don't fail the import, just log the error
      }
      
      res.json(result);
    } catch (error) {
      console.error("Error importing database:", error);
      res.status(500).json({ error: "Failed to import database" });
    }
  });

  app.post("/api/database/telegram/test", requireAdmin, async (req, res) => {
    try {
      let { botToken, channelId, useStored } = req.body;

      if (useStored) {
        const encryptedToken = await storage.getSetting("telegram_bot_token");
        const storedChannelId = await storage.getSetting("telegram_channel_id");
        
        if (!encryptedToken || !storedChannelId) {
          return res.status(400).json({ success: false, message: "No stored Telegram settings found" });
        }
        
        botToken = decryptToken(encryptedToken);
        channelId = storedChannelId;
      }

      if (!botToken || !channelId) {
        return res.status(400).json({ success: false, message: "Bot token and channel ID are required" });
      }

      const result = await testTelegramConnection(botToken, channelId);
      res.json(result);
    } catch (error) {
      console.error("Error testing Telegram connection:", error);
      res.status(500).json({ success: false, message: "Failed to test Telegram connection" });
    }
  });

  app.post("/api/database/telegram/send-backup", requireAdmin, async (req, res) => {
    try {
      let { botToken, channelId, useStored } = req.body;

      if (useStored) {
        const encryptedToken = await storage.getSetting("telegram_bot_token");
        const storedChannelId = await storage.getSetting("telegram_channel_id");
        
        if (!encryptedToken || !storedChannelId) {
          return res.status(400).json({ success: false, message: "No stored Telegram settings found" });
        }
        
        botToken = decryptToken(encryptedToken);
        channelId = storedChannelId;
      }

      if (!botToken || !channelId) {
        return res.status(400).json({ success: false, message: "Bot token and channel ID are required" });
      }

      const jobId = generateJobId();
      
      const exportData = await exportDatabase(jobId, broadcastDatabaseProgress);
      const jsonString = JSON.stringify(exportData, null, 2);
      const filename = `buybit-backup-${new Date().toISOString().split("T")[0]}.json`;

      const result = await sendBackupToTelegram(botToken, channelId, jsonString, filename, broadcastDatabaseProgress, jobId);
      
      res.json(result);
    } catch (error) {
      console.error("Error sending backup to Telegram:", error);
      res.status(500).json({ success: false, message: "Failed to send backup to Telegram" });
    }
  });

  // WebSocket servers using noServer mode to avoid intercepting Vite HMR upgrades

  // Admin WS endpoints accept the token via Sec-WebSocket-Protocol; we must
  // echo back the first requested subprotocol or browsers will reject the handshake.
  const echoProto = (protocols: Set<string>) => {
    const first = protocols.values().next().value;
    return first || false;
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, handleProtocols: echoProto });
  const ordersWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, handleProtocols: echoProto });
  const productsWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const sessionWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const databaseWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, handleProtocols: echoProto });
  const themeWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const reviewsWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const statusWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const updateWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, handleProtocols: echoProto });
  const creditsWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, handleProtocols: echoProto });
  const referralsWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, handleProtocols: echoProto });

  // Manual WebSocket upgrade router — only handle /ws/* paths, leave others for Vite HMR
  // Admin-only WS endpoints stream sensitive PII (orders, DB ops, update progress)
  // and MUST require a valid admin session token at handshake time.
  const ADMIN_WS_PATHS = new Set(["/ws/orders", "/ws/database", "/ws/updates", "/ws/referrals"]);
  const AUTH_WS_PATHS = new Set([...ADMIN_WS_PATHS, "/ws/credits"]);

  httpServer.on("upgrade", async (req, socket, head) => {
    try {
    const parsed = req.url ? new URL(req.url, "http://localhost") : null;
    const pathname = parsed?.pathname || "";
    if (!pathname.startsWith("/ws/")) return; // Let Vite handle non-/ws/ upgrades

    const wsMap: Record<string, WebSocketServer> = {
      "/ws/payments": wss,
      "/ws/orders": ordersWss,
      "/ws/products": productsWss,
      "/ws/session": sessionWss,
      "/ws/database": databaseWss,
      "/ws/theme": themeWss,
      "/ws/reviews": reviewsWss,
      "/ws/status": statusWss,
      "/ws/updates": updateWss,
      "/ws/credits": creditsWss,
      "/ws/referrals": referralsWss,
    };
    const server = wsMap[pathname];
    if (!server) {
      socket.destroy();
      return;
    }

    // Enforce admin auth on sensitive WS endpoints.
    // Token is read from the Sec-WebSocket-Protocol header (preferred — not
    // logged by proxies) with a fallback to ?token= query string.
    const protoHeader = req.headers["sec-websocket-protocol"] as string | undefined;
    const protoToken = protoHeader?.split(",").map(p => p.trim()).find(Boolean);
    const authenticatedToken = protoToken || parsed?.searchParams.get("token") || undefined;
    let authenticatedSession: AuthSession | undefined;
    if (AUTH_WS_PATHS.has(pathname) || (pathname === "/ws/payments" && authenticatedToken)) {
      authenticatedSession = authenticatedToken ? await validateSession(authenticatedToken) : undefined;
      if (!authenticatedSession || (ADMIN_WS_PATHS.has(pathname) && authenticatedSession.role !== "admin")) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    if (socket.destroyed) return;

    server.handleUpgrade(req, socket as any, head, (ws) => {
      // Every authenticated stream closes when its session is revoked.
      if (authenticatedToken && authenticatedSession) {
        registerSessionWs(authenticatedToken, ws);
      }
      if (pathname === "/ws/payments" && authenticatedSession) paymentSocketSessions.set(ws, authenticatedSession);
      if (pathname === "/ws/credits" && authenticatedSession) {
        creditSubscribers.set(ws, {
          userId: authenticatedSession.userId,
          role: authenticatedSession.role,
        });
      }
      server.emit("connection", ws, req);
    });
    } catch { socket.destroy(); }
  });

  reviewsWss.on("connection", (ws) => {
    reviewSubscribers.add(ws);
    
    ws.on("close", () => {
      reviewSubscribers.delete(ws);
    });
    
    ws.on("error", () => {
      reviewSubscribers.delete(ws);
    });
  });

  statusWss.on("connection", async (ws) => {
    statusSubscribers.add(ws);
    
    try {
      const statuses: Record<string, any> = {};
      statuses.server = { status: "operational", message: "Server is running" };

      const [tokenApi, creditApi, additionalApi] = await Promise.all([getTokenGatewayStatus(), getMiraiSubGatewayStatus(), getVietcodGatewayStatus()]);
      statuses.tokenApi = tokenApi;
      statuses.creditApi = creditApi;
      statuses.additionalApi = additionalApi;
      statuses.additionalApi = { ...statuses.additionalApi, message: statuses.additionalApi.message.replaceAll("Unlimited AI API", "Unlimited AI access") };
      for (const key of ["tokenApi", "creditApi", "additionalApi"]) {
        const message = statuses[key].message;
        if (typeof message === "string") {
          statuses[key] = { ...statuses[key], message: message.replaceAll("Token API endpoint", "Token access endpoint").replaceAll("Token API", "Token access service").replaceAll("Credit API gateway", "Credit access service").replaceAll("Unlimited AI API", "Unlimited AI access") };
        }
      }
      try {
        if (nowPaymentsService.isConfigured()) {
          const apiStatus = await nowPaymentsService.getApiStatus();
          statuses.payment = { 
            status: apiStatus.message === "OK" ? "operational" : "degraded",
            message: apiStatus.message === "OK" ? "Payment gateway is operational" : `Payment gateway: ${apiStatus.message}`,
            configured: true
          };
        } else {
          statuses.payment = { status: "unconfigured", message: "Payment gateway not configured", configured: false };
        }
      } catch (e: any) {
        statuses.payment = { status: "down", message: e.message || "Payment gateway unreachable", configured: nowPaymentsService.isConfigured() };
      }
      try {
        await storage.getAllProducts();
        statuses.database = { status: "operational", message: "Database is connected" };
      } catch (e: any) {
        statuses.database = { status: "down", message: e.message || "Database unreachable" };
      }
      const smtpHost = await storage.getSetting("smtp_host");
      const smtpUser = await storage.getSetting("smtp_user");
      if (smtpHost && smtpUser) {
        statuses.email = { status: "operational", message: "SMTP configured", configured: true };
      } else {
        statuses.email = { status: "unconfigured", message: "SMTP not configured", configured: false };
      }
      statuses.websocket = { status: "operational", message: `${productSubscribers.size + statusSubscribers.size} active connections` };
      const overallStatus = Object.values(statuses).some((s: any) => s.status === "down") 
        ? "degraded" 
        : Object.values(statuses).every((s: any) => s.status === "operational" || s.status === "unconfigured") 
          ? "operational" 
          : "degraded";
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "status_update", overall: overallStatus, services: statuses, timestamp: Date.now() }));
      }
    } catch (e) {}
    
    ws.on("close", () => {
      statusSubscribers.delete(ws);
    });
    
    ws.on("error", () => {
      statusSubscribers.delete(ws);
    });
  });

  async function broadcastStatus() {
    if (statusSubscribers.size === 0) return;
    try {
      const statuses: Record<string, any> = {};
      statuses.server = { status: "operational", message: "Server is running" };

      const [tokenApi, creditApi, additionalApi] = await Promise.all([getTokenGatewayStatus(), getMiraiSubGatewayStatus(), getVietcodGatewayStatus()]);
      statuses.tokenApi = tokenApi;
      statuses.creditApi = creditApi;
      statuses.additionalApi = additionalApi;
      statuses.tokenApi = { ...statuses.tokenApi, message: statuses.tokenApi.message.replaceAll("Token API endpoint", "Token access endpoint").replaceAll("Token API", "Token access service") };
      statuses.creditApi = { ...statuses.creditApi, message: statuses.creditApi.message.replaceAll("Credit API gateway", "Credit access service") };
      statuses.additionalApi = { ...statuses.additionalApi, message: statuses.additionalApi.message.replaceAll("Unlimited AI API", "Unlimited AI access") };
      
      try {
        if (nowPaymentsService.isConfigured()) {
          const apiStatus = await nowPaymentsService.getApiStatus();
          statuses.payment = { 
            status: apiStatus.message === "OK" ? "operational" : "degraded",
            message: apiStatus.message === "OK" ? "Payment gateway is operational" : `Payment gateway: ${apiStatus.message}`,
            configured: true
          };
        } else {
          statuses.payment = { status: "unconfigured", message: "Payment gateway not configured", configured: false };
        }
      } catch (e: any) {
        statuses.payment = { status: "down", message: e.message || "Payment gateway unreachable", configured: nowPaymentsService.isConfigured() };
      }
      
      try {
        await storage.getAllProducts();
        statuses.database = { status: "operational", message: "Database is connected" };
      } catch (e: any) {
        statuses.database = { status: "down", message: e.message || "Database unreachable" };
      }
      
      const smtpHost = await storage.getSetting("smtp_host");
      const smtpUser = await storage.getSetting("smtp_user");
      if (smtpHost && smtpUser) {
        statuses.email = { status: "operational", message: "SMTP configured", configured: true };
      } else {
        statuses.email = { status: "unconfigured", message: "SMTP not configured", configured: false };
      }
      
      statuses.websocket = { status: "operational", message: `${productSubscribers.size + statusSubscribers.size} active connections` };
      
      const overallStatus = Object.values(statuses).some((s: any) => s.status === "down") 
        ? "degraded" 
        : Object.values(statuses).every((s: any) => s.status === "operational" || s.status === "unconfigured") 
          ? "operational" 
          : "degraded";
      
      const message = JSON.stringify({ type: "status_update", overall: overallStatus, services: statuses, timestamp: Date.now() });
      statusSubscribers.forEach((ws) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(message);
        }
      });
    } catch (e) {
      // Silently handle broadcast errors
    }
  }
  
  const statusBroadcastInterval = setInterval(broadcastStatus, 30000);
  statusBroadcastInterval.unref();
  httpServer.once("close", () => clearInterval(statusBroadcastInterval));

  themeWss.on("connection", (ws) => {
    themeSubscribers.add(ws);
    
    ws.on("close", () => {
      themeSubscribers.delete(ws);
    });
    
    ws.on("error", () => {
      themeSubscribers.delete(ws);
    });
  });

  databaseWss.on("connection", (ws) => {
    databaseSubscribers.add(ws);
    
    ws.on("close", () => {
      databaseSubscribers.delete(ws);
    });
    
    ws.on("error", () => {
      databaseSubscribers.delete(ws);
    });
  });

  updateWss.on("connection", (ws) => {
    updateSubscribers.add(ws);

    ws.on("close", () => {
      updateSubscribers.delete(ws);
    });

    ws.on("error", () => {
      updateSubscribers.delete(ws);
    });
  });
  
  sessionWss.on("connection", (ws) => {
    let sessionToken: string | null = null;
    const timeout = setTimeout(() => ws.close(4401, "Authentication required"), 10_000);
    timeout.unref();
    const cleanup = () => {
      clearTimeout(timeout);
      if (!sessionToken) return;
      const subscribers = sessionSubscribers.get(sessionToken);
      subscribers?.delete(ws);
      if (!subscribers?.size) sessionSubscribers.delete(sessionToken);
    };
    let authenticating = false;
    ws.on("message", async (message) => {
      if (sessionToken || authenticating) return;
      authenticating = true;
      try {
        const data = JSON.parse(message.toString());
        if (data?.type !== "auth" || typeof data.token !== "string" || !await validateSession(data.token)) {
          ws.close(4401, "Invalid session");
          return;
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        sessionToken = data.token;
        clearTimeout(timeout);
        const subscribers = sessionSubscribers.get(data.token) || new Set<WebSocket>();
        subscribers.add(ws);
        sessionSubscribers.set(data.token, subscribers);
        registerSessionWs(data.token, ws);
      } catch { ws.close(4401, "Invalid session"); }
    });
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  productsWss.on("connection", (ws) => {
    productSubscribers.add(ws);
    
    ws.on("close", () => {
      productSubscribers.delete(ws);
    });
    
    ws.on("error", () => {
      productSubscribers.delete(ws);
    });
  });
  
  ordersWss.on("connection", (ws) => {
    orderSubscribers.add(ws);
    
    ws.on("close", () => {
      orderSubscribers.delete(ws);
    });
    
    ws.on("error", () => {
      orderSubscribers.delete(ws);
    });
  });

  referralsWss.on("connection", (ws) => {
    referralSubscribers.add(ws);
    const cleanup = () => referralSubscribers.delete(ws);
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  creditsWss.on("connection", (ws) => {
    const cleanup = () => creditSubscribers.delete(ws);
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  wss.on("connection", (ws) => {
    let subscribedPaymentId: string | null = null;
    let generation = 0;
    let messageCount = 0;
    let windowStart = Date.now();
    const unsubscribe = () => {
      generation++;
      if (!subscribedPaymentId) return;
      const subscribers = paymentSubscriptions.get(subscribedPaymentId);
      subscribers?.delete(ws);
      if (!subscribers?.size) paymentSubscriptions.delete(subscribedPaymentId);
      subscribedPaymentId = null;
    };
    ws.on("message", async (message) => {
      if (Date.now() - windowStart >= 60_000) { messageCount = 0; windowStart = Date.now(); }
      if (++messageCount > 30) { ws.close(1008, "Too many subscriptions"); return; }
      try {
        const data = JSON.parse(message.toString());
        if (data?.type === "unsubscribe") { unsubscribe(); return; }
        if (data?.type !== "subscribe") return;
        unsubscribe();
        const version = generation;
        const input = z.object({ paymentId: z.string().min(1).max(200), paymentAccessToken: z.string().max(2048).optional() }).parse(data);
        const order = await storage.getOrderByPaymentId(input.paymentId);
        const allowed = order && await canAccessOrder(order, paymentSocketSessions.get(ws), input.paymentAccessToken);
        if (version !== generation || ws.readyState !== WebSocket.OPEN) return;
        if (!allowed) { ws.send(JSON.stringify({ type: "error", error: "Payment not found" })); return; }
        subscribedPaymentId = input.paymentId;
        const subscribers = paymentSubscriptions.get(input.paymentId) || new Set<WebSocket>();
        subscribers.add(ws);
        paymentSubscriptions.set(input.paymentId, subscribers);
        if (nowPaymentsService.isConfigured()) {
          const status = await nowPaymentsService.getPaymentStatus(input.paymentId);
          await applyOrderGatewayStatus(order, status);
          if (version === generation && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "payment_status", paymentId: input.paymentId, status: toCustomerPaymentStatus(status as any) }));
          }
        }
      } catch {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "error", error: "Payment status unavailable" }));
      }
    });
    ws.on("close", unsubscribe);
    ws.on("error", unsubscribe);
  });

  // Polling endpoint for payment status (fallback for WebSocket)
  app.get("/api/payments/:paymentId/poll", async (req, res) => {
    try {
      const order = await storage.getOrderByPaymentId(req.params.paymentId);
      if (!order || !await canAccessOrder(order, getRequestSession(req)?.session, req.get("x-payment-access-token"))) {
        return res.status(404).json({ error: "Payment not found" });
      }
      if (!nowPaymentsService.isConfigured()) {
        return res.status(400).json({ error: "Payment gateway not configured" });
      }

      const status = await nowPaymentsService.getPaymentStatus(req.params.paymentId);
      
      // Validate binding/amount before publishing any gateway status.
      await applyOrderGatewayStatus(order, status);
      broadcastPaymentStatus(req.params.paymentId, status);
      res.json(toCustomerPaymentStatus(status as any));
    } catch (error: any) {
      console.error("Error polling payment status:", error);
      res.status(500).json({ error: error.message || "Failed to poll payment status" });
    }
  });

  // Start automatic background polling for pending orders
  startOrderPolling();

  return httpServer;
}
