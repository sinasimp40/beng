import type { BackupProgress, CreditTelegramEvent, Order } from "@shared/schema";

const TELEGRAM_API_BASE = 'https://api.telegram.org/bot';

export async function sendOrderNotification(
  botToken: string,
  channelId: string,
  order: Order,
  isStatusChange: boolean = false
): Promise<{ success: boolean; message: string }> {
  try {
    const statusEmoji = order.status === 'completed' ? '✅' : 
                        order.status === 'partially_paid' ? '⚠️' :
                        order.status === 'pending' ? '⏳' : 
                        order.status === 'confirming' ? '🔄' : 
                        order.status === 'failed' ? '❌' : 
                        order.status === 'expired' ? '⌛' : '📦';
    
    const header = isStatusChange ? '🔔 ORDER STATUS UPDATE' : '🆕 NEW ORDER';
    
    let message = `${header}\n`;
    message += `━━━━━━━━━━━━━━━━━━━━━\n`;
    message += `📋 Order ID: ${order.orderId}\n`;
    message += `🛍️ Product: ${order.productName || 'N/A'}\n`;
    message += `📦 Quantity: ${order.quantity}\n`;
    message += `💰 Amount: $${order.totalAmount?.toFixed(2) || '0.00'}\n`;
    const statusLabel = order.status === 'partially_paid' ? 'PARTIALLY PAID' : order.status?.toUpperCase();
    message += `${statusEmoji} Status: ${statusLabel}\n`;
    
    if (order.email) {
      message += `📧 Email: ${order.email}\n`;
    }
    
    if (order.ipAddress) message += `🌐 IP: ${order.ipAddress}\n`;
    if (order.country) message += `📍 Country: ${order.country}\n`;

    if (order.paymentMethod === "credit") {
      message += `💳 Payment: Account credit\n`;
    } else if (order.payCurrency) {
      message += `💎 Crypto: ${order.payCurrency.toUpperCase()}\n`;
    } else if (order.paymentMethod === "crypto") {
      message += `💳 Payment: Cryptocurrency\n`;
    }
    
    if (order.status === 'completed' && order.sentStock) {
      message += `📤 DELIVERED ITEMS:\n`;
      message += `${order.sentStock}\n`;
      message += `━━━━━━━━━━━━━━━━━━━━━\n`;
    }
    
    message += `━━━━━━━━━━━━━━━━━━━━━\n`;
    message += `🕐 ${new Date().toISOString()}`;

    const response = await fetch(`${TELEGRAM_API_BASE}${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: channelId,
        text: message,
      }),
      signal: AbortSignal.timeout(20_000),
    });

    const data = await response.json() as TelegramResponse;
    
    if (!data.ok) {
      console.error('Telegram order notification failed:', data.description);
      return { success: false, message: `Failed: ${data.description}` };
    }

    return { success: true, message: 'Order notification sent' };
  } catch (error) {
    console.error('Telegram order notification error:', error);
    return { success: false, message: `Error: ${(error as Error).message}` };
  }
}

export async function sendReferralVisitNotification(
  botToken: string,
  channelId: string,
  details: {
    label: string;
    code: string;
    linkDailyVisits: number;
    totalDailyVisits: number;
    ipAddress: string;
    country: string;
  },
): Promise<{ success: boolean; message: string }> {
  try {
    const clean = (value: string, fallback: string) => value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[\r\n]+/g, " ").trim().slice(0, 160) || fallback;
    const message = [
      "🔗 NEW REFERRAL VISIT",
      "━━━━━━━━━━━━━━━━━━━━━",
      `Link: ${clean(details.label, "Unnamed link")}`,
      `Code: ${clean(details.code, "Unknown")}`,
      `Link visits today: ${Math.max(0, details.linkDailyVisits).toLocaleString()}`,
      `Total visits today: ${Math.max(0, details.totalDailyVisits).toLocaleString()}`,
      `IP: ${clean(details.ipAddress, "Unavailable")}`,
      `Country: ${clean(details.country, "Unavailable")}`,
    ].join("\n");
    const response = await fetch(`${TELEGRAM_API_BASE}${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: channelId, text: message }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await response.json() as TelegramResponse;
    if (!data.ok) {
      return { success: false, message: `Failed: ${data.description || "Telegram request failed"}` };
    }
    return { success: true, message: "Referral visit notification sent" };
  } catch (error) {
    return { success: false, message: `Error: ${(error as Error).message}` };
  }
}
export async function sendCreditTopupNotification(
  botToken: string,
  channelId: string,
  event: CreditTelegramEvent,
): Promise<{ success: boolean; message: string }> {
  try {
    const statusLabels: Record<string, { emoji: string; label: string }> = {
      pending: { emoji: "⏳", label: "PAYMENT CREATED" },
      confirming: { emoji: "🔄", label: "CONFIRMING" },
      partially_paid: { emoji: "⚠️", label: "PARTIALLY PAID" },
      completed: { emoji: "✅", label: "COMPLETED" },
      failed: { emoji: "❌", label: "FAILED" },
      expired: { emoji: "⌛", label: "EXPIRED" },
      refunded: { emoji: "↩️", label: "REFUNDED" },
    };
    const status = statusLabels[event.eventStatus] || {
      emoji: "ℹ️",
      label: event.eventStatus.replaceAll("_", " ").toUpperCase(),
    };
    const message = [
      `${status.emoji} CREDIT TOP-UP ${status.label}`,
      "━━━━━━━━━━━━━━━━━━━━━",
      `Top-up ID: ${event.topupId}`,
      `Customer: ${event.userEmail}`,
      `Amount: $${(event.amountCents / 100).toFixed(2)}`,
      `Currency: ${event.payCurrency.toUpperCase()}`,
      event.paymentId ? `Payment ID: ${event.paymentId}` : null,
      event.gatewayStatus ? `Gateway status: ${event.gatewayStatus}` : null,
      "━━━━━━━━━━━━━━━━━━━━━",
      new Date().toISOString(),
    ].filter(Boolean).join("\n");

    const response = await fetch(`${TELEGRAM_API_BASE}${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: channelId, text: message }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await response.json() as TelegramResponse;
    if (!data.ok) {
      console.error("Telegram credit notification failed:", data.description);
      return { success: false, message: `Failed: ${data.description}` };
    }
    return { success: true, message: "Credit top-up notification sent" };
  } catch (error) {
    console.error("Telegram credit notification error:", error);
    return { success: false, message: `Error: ${(error as Error).message}` };
  }
}

interface TelegramResponse {
  ok: boolean;
  result?: unknown;
  description?: string;
}

export async function testTelegramConnection(
  botToken: string,
  channelId: string
): Promise<{ success: boolean; message: string }> {
  try {
    const response = await fetch(`${TELEGRAM_API_BASE}${botToken}/getMe`);
    const data = await response.json() as TelegramResponse;
    
    if (!data.ok) {
      return { success: false, message: `Invalid bot token: ${data.description}` };
    }

    const testMessage = await fetch(`${TELEGRAM_API_BASE}${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: channelId,
        text: 'Database Backup Bot connected successfully!',
      }),
    });
    
    const testData = await testMessage.json() as TelegramResponse;
    
    if (!testData.ok) {
      return { success: false, message: `Cannot send to channel: ${testData.description}` };
    }

    return { success: true, message: 'Telegram connection successful!' };
  } catch (error) {
    return { success: false, message: `Connection error: ${(error as Error).message}` };
  }
}

export async function sendBackupToTelegram(
  botToken: string,
  channelId: string,
  backupData: string,
  filename: string,
  onProgress?: (progress: BackupProgress) => void,
  jobId?: string
): Promise<{ success: boolean; message: string }> {
  try {
    if (onProgress && jobId) {
      onProgress({
        jobId,
        phase: 'uploading',
        percent: 50,
        message: 'Uploading backup to Telegram...',
      });
    }

    const blob = new Blob([backupData], { type: 'application/json' });
    const formData = new FormData();
    formData.append('chat_id', channelId);
    formData.append('document', blob, filename);
    formData.append('caption', `Database Backup\nDate: ${new Date().toISOString()}\nSize: ${(backupData.length / 1024).toFixed(2)} KB`);

    const response = await fetch(`${TELEGRAM_API_BASE}${botToken}/sendDocument`, {
      method: 'POST',
      body: formData,
    });

    const data = await response.json() as TelegramResponse;

    if (onProgress && jobId) {
      onProgress({
        jobId,
        phase: data.ok ? 'completed' : 'error',
        percent: data.ok ? 100 : 0,
        message: data.ok ? 'Backup sent to Telegram successfully!' : `Failed: ${data.description}`,
      });
    }

    if (!data.ok) {
      return { success: false, message: `Failed to send backup: ${data.description}` };
    }

    return { success: true, message: 'Backup sent to Telegram successfully!' };
  } catch (error) {
    if (onProgress && jobId) {
      onProgress({
        jobId,
        phase: 'error',
        percent: 0,
        message: `Upload error: ${(error as Error).message}`,
      });
    }
    return { success: false, message: `Upload error: ${(error as Error).message}` };
  }
}
