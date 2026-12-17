import { db, pool } from "../db";
import { users, products, orders, orderItems, creditTopups, creditTransactions, creditTelegramEvents, emailTemplates, settings, passwordResetTokens, reviews, referralLinks, referralVisits, referralDailyReports, marketingCampaigns, marketingRecipients, marketingUnsubscribes } from "@shared/schema";
import type { BackupProgress, DatabaseExport } from "@shared/schema";
import { WebSocket } from "ws";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { adminTrackingPredicate, sanitizeTracking } from "../visitor-tracking";

const TABLES = [
  { name: 'users', table: users },
  { name: 'products', table: products },
  { name: 'orders', table: orders },
  { name: 'orderItems', table: orderItems },
  { name: 'creditTopups', table: creditTopups },
  { name: 'creditTransactions', table: creditTransactions },
  { name: 'creditTelegramEvents', table: creditTelegramEvents },
  { name: 'emailTemplates', table: emailTemplates },
  { name: 'marketingCampaigns', table: marketingCampaigns },
  { name: 'marketingRecipients', table: marketingRecipients },
  { name: 'marketingUnsubscribes', table: marketingUnsubscribes },
  { name: 'settings', table: settings },
  { name: 'passwordResetTokens', table: passwordResetTokens },
  { name: 'reviews', table: reviews },
  { name: 'referralLinks', table: referralLinks },
  { name: 'referralVisits', table: referralVisits },
  { name: 'referralDailyReports', table: referralDailyReports },
];

const CHUNK_SIZE = 100;

type ProgressCallback = (progress: BackupProgress) => void;

function describeImportError(error: any): string {
  const code = String(error?.code || '');
  const constraint = error?.constraint ? String(error.constraint).replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 100) : '';
  if (code === '23505') return `Unique value already exists${constraint ? ` (${constraint})` : ''}`;
  if (code === '23503') return 'A referenced record is missing';
  if (code === '23502') return 'A required value is missing';
  if (code === '22P02') return 'A value has an invalid format';
  if (code) return `Database rejected this row (error ${code})`;
  return 'This row could not be imported; check the server log for details';
}

function sanitizeSettingValue(key: string, value: string): string {
  if (key !== 'mirai_activity_log') return value;
  try {
    const activity: unknown = JSON.parse(value || '[]');
    if (!Array.isArray(activity)) return value;
    return JSON.stringify(activity.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const sanitized = { ...(entry as Record<string, unknown>) };
      delete sanitized.ip;
      delete sanitized.ipAddress;
      delete sanitized.ip_address;
      return sanitized;
    }));
  } catch {
    return value;
  }
}

const ENCRYPTION_ALGORITHM = 'aes-256-gcm';

let cachedEncryptionKey: string | null = null;

async function getEncryptionKey(): Promise<string> {
  if (cachedEncryptionKey) {
    return cachedEncryptionKey;
  }
  
  if (process.env.ENCRYPTION_KEY) {
    cachedEncryptionKey = process.env.ENCRYPTION_KEY;
    return cachedEncryptionKey;
  }
  
  const { db } = await import("../db");
  const { settings } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  
  const result = await db.select().from(settings).where(eq(settings.key, "encryption_key"));
  
  if (result.length > 0 && result[0].value) {
    cachedEncryptionKey = result[0].value;
    return cachedEncryptionKey;
  }
  
  const newKey = crypto.randomBytes(32).toString('hex');
  await db.insert(settings).values({ key: "encryption_key", value: newKey }).onConflictDoNothing();
  // Another worker may have won the insert; every process must use the stored key.
  const [stored] = await db.select().from(settings).where(eq(settings.key, "encryption_key"));
  if (!stored?.value) throw new Error("Encryption key could not be initialized");
  cachedEncryptionKey = stored.value;
  console.log("Initialized encryption key from database");
  return stored.value;
}

function getEncryptionKeySync(): string {
  if (cachedEncryptionKey) {
    return cachedEncryptionKey;
  }
  if (process.env.ENCRYPTION_KEY) {
    cachedEncryptionKey = process.env.ENCRYPTION_KEY;
    return cachedEncryptionKey;
  }
  throw new Error("Encryption key not initialized. Call initializeEncryption() first.");
}

export async function initializeEncryption(): Promise<void> {
  await getEncryptionKey();
}

export async function getApplicationSigningKey(purpose: string): Promise<Buffer> {
  const key = Buffer.from(await getEncryptionKey(), "hex");
  if (key.length !== 32) throw new Error("Invalid application encryption key");
  return crypto.createHmac("sha256", key).update("buybit-signing:" + purpose).digest();
}

export function encryptToken(token: string): string {
  const encryptionKey = getEncryptionKeySync();
  const iv = crypto.randomBytes(16);
  // Encryption key is a 64-char hex string representing 32 bytes
  const key = Buffer.from(encryptionKey, 'hex');
  const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);
  
  let encrypted = cipher.update(token, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();
  
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

export function decryptToken(encryptedToken: string): string {
  try {
    const encryptionKey = getEncryptionKeySync();
    const parts = encryptedToken.split(':');
    if (parts.length !== 3) {
      console.log('Token not in encrypted format, returning as-is');
      return encryptedToken;
    }
    
    const [ivHex, authTagHex, encrypted] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    
    // Try new correct method first (hex decode the full key)
    try {
      const key = Buffer.from(encryptionKey, 'hex');
      const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, iv);
      decipher.setAuthTag(authTag);
      let decrypted = decipher.update(encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      console.log('Token decrypted successfully with new method');
      return decrypted;
    } catch (newMethodError) {
      console.log('New decryption method failed, trying legacy method...');
      // Fall back to old buggy method for backward compatibility
      try {
        const legacyKey = Buffer.from(encryptionKey.slice(0, 32).padEnd(32, '0'));
        const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, legacyKey, iv);
        decipher.setAuthTag(authTag);
        let decrypted = decipher.update(encrypted, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        console.log('Token decrypted successfully with legacy method');
        return decrypted;
      } catch (legacyError) {
        console.error('Both decryption methods failed');
        throw legacyError;
      }
    }
  } catch (error) {
    console.error('Failed to decrypt token:', error);
    return encryptedToken;
  }
}

async function countAllRows(): Promise<{ total: number; perTable: Record<string, number> }> {
  const perTable: Record<string, number> = {};
  let total = 0;
  
  for (const { name, table } of TABLES) {
    try {
      const rows = await db.select().from(table);
      perTable[name] = rows.length;
      total += rows.length;
    } catch (error) {
      perTable[name] = 0;
    }
  }
  
  return { total, perTable };
}

export async function exportDatabase(
  jobId: string,
  onProgress: ProgressCallback
): Promise<DatabaseExport> {
  const exportData: DatabaseExport = {
    version: '1.0.0',
    exportedAt: new Date().toISOString(),
    tables: {},
  };

  let lastEmittedPercent = -1;

  const emitProgress = (percent: number, message: string, tableName?: string, totalRows?: number, processedRows?: number) => {
    const roundedPercent = Math.floor(percent);
    if (roundedPercent !== lastEmittedPercent && roundedPercent >= 0 && roundedPercent <= 100) {
      lastEmittedPercent = roundedPercent;
      onProgress({
        jobId,
        phase: 'exporting',
        percent: roundedPercent,
        message,
        tableName,
        totalRows,
        processedRows,
      });
    }
  };

  onProgress({
    jobId,
    phase: 'preparing',
    percent: 0,
    message: 'Counting rows for progress tracking...',
  });

  const { total: totalRows, perTable: rowCounts } = await countAllRows();
  let processedRows = 0;
  const isAdministrator = adminTrackingPredicate(await db.select().from(users));

  for (const { name, table } of TABLES) {
    const tableRowCount = rowCounts[name] || 0;
    
    emitProgress(
      totalRows > 0 ? (processedRows / totalRows) * 100 : 0,
      `Exporting table: ${name}`,
      name,
      tableRowCount,
      0
    );

    try {
      const rows = await db.select().from(table);
      
      // For settings table, decrypt sensitive values so they can be re-encrypted on import
      let processedData = rows as Record<string, unknown>[];
      if (name === 'orders' || name === 'users' || name === 'creditTopups') {
        processedData = rows.map(row => sanitizeTracking(row as Record<string, unknown>, isAdministrator(row as any)));
      }
      if (name === 'settings') {
        processedData = rows.map((row: any) => {
          const sanitizedValue = sanitizeSettingValue(String(row.key), String(row.value ?? ''));
          if (row.key === 'telegram_bot_token' && row.value) {
            try {
              const decrypted = decryptToken(row.value);
              // Mark as decrypted so import knows to encrypt it
              return { ...row, value: `PLAIN:${decrypted}` };
            } catch {
              return { ...row, value: sanitizedValue };
            }
          }
          return { ...row, value: sanitizedValue };
        });
      }
      
      exportData.tables[name] = {
        rowCount: rows.length,
        data: processedData,
      };

      for (let i = 0; i < rows.length; i++) {
        processedRows++;
        emitProgress(
          (processedRows / totalRows) * 100,
          `Exporting ${name}: ${i + 1}/${rows.length} rows`,
          name,
          rows.length,
          i + 1
        );
      }
    } catch (error) {
      console.error(`Error exporting table ${name}:`, error);
      exportData.tables[name] = { rowCount: 0, data: [] };
    }
  }

  onProgress({
    jobId,
    phase: 'completed',
    percent: 100,
    message: 'Database export completed successfully',
  });

  return exportData;
}

export function clearEncryptionCache(): void {
  cachedEncryptionKey = null;
}

export async function reloadEncryptionKey(): Promise<void> {
  cachedEncryptionKey = null;
  await getEncryptionKey();
  console.log("Encryption key reloaded from database");
}

export async function importDatabase(
  jobId: string,
  importData: DatabaseExport,
  onProgress: ProgressCallback
): Promise<{ success: boolean; message: string; details: Record<string, number>; errors: string[] }> {
  const details: Record<string, number> = {};
  const importErrorMessages: string[] = [];
  let importErrors = 0;
  let lastEmittedPercent = -1;

  const emitProgress = (percent: number, message: string, tableName?: string, totalRows?: number, processedRows?: number) => {
    const roundedPercent = Math.floor(percent);
    if (roundedPercent !== lastEmittedPercent && roundedPercent >= 0 && roundedPercent <= 100) {
      lastEmittedPercent = roundedPercent;
      onProgress({
        jobId,
        phase: 'importing',
        percent: roundedPercent,
        message,
        tableName,
        totalRows,
        processedRows,
      });
    }
  };

  onProgress({
    jobId,
    phase: 'preparing',
    percent: 0,
    message: 'Validating import data...',
  });

  if (!importData.version || !importData.tables) {
    onProgress({
      jobId,
      phase: 'error',
      percent: 0,
      message: 'Invalid import file format',
    });
    return { success: false, message: 'Invalid import file format', details, errors: [] };
  }

  for (const [tableName, tableInfo] of Object.entries(importData.tables)) {
    if (!tableInfo || !Array.isArray(tableInfo.data)) {
      const message = `Invalid import file: table "${tableName}" does not contain a data array`;
      onProgress({ jobId, phase: 'error', percent: 0, message });
      return { success: false, message, details, errors: [] };
    }
  }

  // Existing installs can have the same email with a different generated ID.
  // Map backup user IDs to current account IDs before importing references.
  // A balance cannot be merged if the backup carries a ledger for the same user
  // but the destination balance differs, or the cached balance becomes invalid.
  const importedLedgerUserIds = new Set(
    (importData.tables.creditTransactions?.data || [])
      .map((row: any) => row.userId)
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0),
  );
  const isAdministrator = adminTrackingPredicate([
    ...await db.select().from(users),
    ...(importData.tables.users?.data || []),
  ]);
  const userIdMap = new Map<string, string>();
  for (const importedUser of (importData.tables.users?.data || []) as Array<{ id: string; email: string; creditBalanceCents?: number }>) {
    const [existingUser] = await db.select().from(users).where(eq(users.email, importedUser.email));
    if (
      existingUser &&
      importedLedgerUserIds.has(importedUser.id) &&
      Number(importedUser.creditBalanceCents || 0) !== Number(existingUser.creditBalanceCents || 0)
    ) {
      const message = `Import conflicts with existing credit history for ${importedUser.email}. Restore into an empty database instead.`;
      onProgress({ jobId, phase: 'error', percent: 0, message });
      return { success: false, message, details, errors: [message] };
    }
    userIdMap.set(importedUser.id, existingUser?.id || importedUser.id);
  }

  // Log what we received for debugging
  console.log('=== Starting Database Import ===');
  console.log('Import file version:', importData.version);
  console.log('Export timestamp:', importData.exportedAt);
  console.log('Tables in import file:', Object.keys(importData.tables));
  for (const [tableName, tableInfo] of Object.entries(importData.tables)) {
    console.log(`  - ${tableName}: ${tableInfo.rowCount} rows`);
  }

  // CRITICAL: Import encryption_key FIRST before any other settings
  // This ensures encrypted values (telegram_bot_token, etc.) can be encrypted correctly during import
  if (importData.tables.settings?.data) {
    const encryptionKeySetting = importData.tables.settings.data.find(
      (s: any) => s.key === 'encryption_key'
    );
    if (encryptionKeySetting) {
      const settingRow = encryptionKeySetting as { key: string; value: string };
      const existing = await db.select().from(settings).where(eq(settings.key, 'encryption_key'));
      if (existing.length > 0) {
        await db.update(settings).set({ value: settingRow.value }).where(eq(settings.key, 'encryption_key'));
      } else {
        await db.insert(settings).values({ key: settingRow.key, value: settingRow.value });
      }
      // Clear the cached encryption key and reload it from database
      // This is critical so encryptToken() works correctly for telegram_bot_token
      clearEncryptionCache();
      await getEncryptionKey(); // Reload the imported key into cache
      console.log('Imported encryption_key and reloaded into cache');
    }
  }

  let totalRowsToImport = 0;
  // Referenced marketing tables must be restored first when an older backup
  // happens to list recipients before campaigns.
  const importTableOrder = [
    ...["marketingCampaigns", "marketingRecipients", "marketingUnsubscribes"].filter(name => importData.tables[name]),
    ...Object.keys(importData.tables).filter(name => !["marketingCampaigns", "marketingRecipients", "marketingUnsubscribes"].includes(name)),
  ];

  for (const tableName of importTableOrder) {
    totalRowsToImport += importData.tables[tableName].data.length;
  }

  let processedRows = 0;

  for (const tableName of importTableOrder) {
    const tableData = importData.tables[tableName];
    const tableConfig = TABLES.find(t => t.name === tableName);
    
    if (!tableConfig) {
      console.log(`Skipping unknown table: ${tableName}`);
      continue;
    }

    emitProgress(
      totalRowsToImport > 0 ? (processedRows / totalRowsToImport) * 100 : 0,
      `Importing table: ${tableName}`,
      tableName,
      tableData.rowCount,
      0
    );

    try {
      const rows = tableData.data;
      let importedCount = 0;

      const errors: string[] = [];
      
      for (let i = 0; i < rows.length; i++) {
        const rawRow = rows[i];
        const row = { ...rawRow } as any;
        if (row.userId && userIdMap.has(row.userId)) row.userId = userIdMap.get(row.userId);
        try {
          if (tableName === 'settings') {
            // Settings table has unique constraint on 'key' column
            // Use upsert: update value if key exists, otherwise insert
            const settingRow = row as { id: string; key: string; value: string };
            let valueToSave = sanitizeSettingValue(settingRow.key, settingRow.value);
            
            // Handle telegram_bot_token specially
            if (settingRow.key === 'telegram_bot_token' && settingRow.value) {
              if (settingRow.value.startsWith('PLAIN:')) {
                // New format: plaintext prefixed with PLAIN:
                const plainToken = settingRow.value.substring(6);
                valueToSave = encryptToken(plainToken);
                console.log('Encrypted telegram_bot_token during import (from PLAIN format)');
              } else if (settingRow.value.includes(':') && settingRow.value.split(':').length === 3) {
                // Old encrypted format - skip it, can't decrypt without original key
                // User will need to re-enter the token
                console.log('Skipping old encrypted telegram_bot_token - user must re-enter');
                valueToSave = ''; // Clear it so user knows to re-enter
              }
              // If it's a plain token (no colons, no prefix), encrypt it
              else if (!settingRow.value.includes(':')) {
                valueToSave = encryptToken(settingRow.value);
                console.log('Encrypted plain telegram_bot_token during import');
              }
            }
            
            const existing = await db.select().from(settings).where(eq(settings.key, settingRow.key));
            if (existing.length > 0) {
              await db.update(settings).set({ value: valueToSave }).where(eq(settings.key, settingRow.key));
            } else {
              await db.insert(settings).values({ key: settingRow.key, value: valueToSave });
            }
          } else if (tableName === 'users') {
            // Users table - check by email (unique) and upsert
            const userRow = sanitizeTracking(row, isAdministrator(row));
            const tracking = { ipAddress: userRow.ipAddress, country: userRow.country, lastSeenAt: isAdministrator(row) ? null : row.lastSeenAt ?? null };
            const existing = await db.select().from(users).where(eq(users.email, userRow.email));
            if (existing.length > 0) {
              // Update existing user (except password if they want to keep existing)
              await db.update(users).set({
                ...tracking,
                password: userRow.password,
                role: userRow.role,
                banned: userRow.banned,
                creditBalanceCents: (userRow as any).creditBalanceCents || 0,
              }).where(eq(users.email, userRow.email));
              console.log(`Updated existing user: ${userRow.email}`);
            } else {
              await db.insert(users).values({
                id: userRow.id,
                email: userRow.email,
                ...tracking,
                password: userRow.password,
                role: userRow.role,
                banned: userRow.banned,
                creditBalanceCents: (userRow as any).creditBalanceCents || 0,
                createdAt: userRow.createdAt,
              });
              console.log(`Inserted new user: ${userRow.email}`);
            }
          } else if (tableName === 'products') {
            // Products table - check by id and upsert
            const productRow = row as any;
            const existing = await db.select().from(products).where(eq(products.id, productRow.id));
            if (existing.length > 0) {
              await db.update(products).set({
                name: productRow.name,
                description: productRow.description,
                price: productRow.price,
                category: productRow.category,
                stock: productRow.stock,
                imageUrl: productRow.imageUrl,
                countries: productRow.countries,
                stockList: productRow.stockList,
                variantGroupTitle: productRow.variantGroupTitle ?? null,
              }).where(eq(products.id, productRow.id));
              console.log(`Updated existing product: ${productRow.name}`);
            } else {
              await db.insert(products).values(productRow);
              console.log(`Inserted new product: ${productRow.name}`);
            }
          } else if (tableName === 'orders') {
            // Orders table - check by id and upsert
            const orderRow = sanitizeTracking(row, isAdministrator(row));
            const existing = await db.select().from(orders).where(eq(orders.id, orderRow.id));
            if (existing.length > 0) {
              await db.update(orders).set({
                ipAddress: orderRow.ipAddress,
                country: orderRow.country,
                orderId: orderRow.orderId,
                userId: orderRow.userId || null,
                productId: orderRow.productId,
                productName: orderRow.productName,
                quantity: orderRow.quantity,
                totalAmount: orderRow.totalAmount,
                status: orderRow.status,
                paymentId: orderRow.paymentId,
                payAddress: orderRow.payAddress,
                payCurrency: orderRow.payCurrency,
                payAmount: orderRow.payAmount,
                email: orderRow.email,
                sentStock: orderRow.sentStock,
                deliveryStatus: orderRow.deliveryStatus || 'pending',
                deliveryAttemptedAt: orderRow.deliveryAttemptedAt || null,
                deliveryAttempts: orderRow.deliveryAttempts || 0,
                deliveryLeaseId: orderRow.deliveryLeaseId || null,
                paymentMethod: orderRow.paymentMethod || 'crypto',
                refundedAt: orderRow.refundedAt || null,
                refundedBy: orderRow.refundedBy || null,
                refundReason: orderRow.refundReason || null,
              }).where(eq(orders.id, orderRow.id));
              console.log(`Updated existing order: ${orderRow.orderId}`);
            } else {
              await db.insert(orders).values(orderRow);
              console.log(`Inserted new order: ${orderRow.orderId}`);
            }
          } else if (tableName === 'creditTopups') {
            await db.insert(creditTopups).values(sanitizeTracking(row, isAdministrator(row))).onConflictDoNothing();
          } else if (tableName === 'orderItems') {
            const orderItemRow = row as any;
            const existing = await db.select().from(orderItems).where(eq(orderItems.id, orderItemRow.id));
            if (existing.length > 0) {
              await db.update(orderItems).set({
                orderId: orderItemRow.orderId,
                productId: orderItemRow.productId,
                productName: orderItemRow.productName,
                quantity: orderItemRow.quantity,
                unitPrice: orderItemRow.unitPrice,
                fulfillmentStatus: orderItemRow.fulfillmentStatus || 'pending',
                fulfilledStock: orderItemRow.fulfilledStock || null,
                providerPackageCode: orderItemRow.providerPackageCode || null,
                providerExternalOrderId: orderItemRow.providerExternalOrderId || null,
                providerOrderNo: orderItemRow.providerOrderNo || null,
                providerApiKey: orderItemRow.providerApiKey || null,
                providerApiKeyHash: orderItemRow.providerApiKeyHash || null,
                providerModels: orderItemRow.providerModels || null,
                providerIdempotencyKey: orderItemRow.providerIdempotencyKey || null,
              }).where(eq(orderItems.id, orderItemRow.id));
            } else {
              await db.insert(orderItems).values({
                ...orderItemRow,
                fulfillmentStatus: orderItemRow.fulfillmentStatus || 'pending',
                fulfilledStock: orderItemRow.fulfilledStock || null,
              });
            }
          } else if (tableName === 'emailTemplates') {
            // Template names are unique and remain stable across database restores,
            // while generated IDs can differ between installations.
            const templateRow = row as any;
            let existing = templateRow.name
              ? await db.select().from(emailTemplates).where(eq(emailTemplates.name, templateRow.name))
              : [];
            if (existing.length === 0 && templateRow.id) {
              existing = await db.select().from(emailTemplates).where(eq(emailTemplates.id, templateRow.id));
            }
            if (existing.length > 0) {
              await db.update(emailTemplates).set({
                name: templateRow.name,
                subject: templateRow.subject,
                htmlContent: templateRow.htmlContent,
                isDefault: templateRow.isDefault,
              }).where(eq(emailTemplates.id, existing[0].id));
            } else {
              await db.insert(emailTemplates).values(templateRow);
            }
          } else if (tableName === 'marketingCampaigns') {
            // Never resume a campaign just because a backup was restored.
            // An administrator must explicitly review and resume it.
            const campaignRow = row as any;
            const safeStatus = ['sending', 'prepared'].includes(campaignRow.status) ? 'paused' : campaignRow.status || 'draft';
            const existing = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, campaignRow.id));
            const values = { ...campaignRow, status: safeStatus, updatedAt: new Date().toISOString() };
            if (existing.length) {
              await db.update(marketingCampaigns).set(values).where(eq(marketingCampaigns.id, campaignRow.id));
            } else {
              await db.insert(marketingCampaigns).values(values);
            }
          } else if (tableName === 'marketingRecipients') {
            // Recipient rows are a delivery audit. A restore must never turn a
            // known delivery result back into pending, and an interrupted SMTP
            // attempt is failed rather than retried because its outcome is unknown.
            const recipientRow = row as any;
            if (recipientRow.status === 'sending') {
              recipientRow.status = 'failed';
              recipientRow.leaseId = null;
              recipientRow.claimedAt = null;
              recipientRow.lastError = 'Delivery outcome was uncertain when this backup was restored; it was not retried automatically.';
            }
            const existing = await db.select().from(marketingRecipients).where(eq(marketingRecipients.id, recipientRow.id));
            const terminal = new Set(['sent', 'failed', 'cancelled']);
            if (existing.length) {
              if (!terminal.has(existing[0].status)) {
                const { id: _recipientId, campaignId: _campaignId, ...recipientUpdates } = recipientRow;
                await db.update(marketingRecipients).set(recipientUpdates).where(eq(marketingRecipients.id, recipientRow.id));
              }
            } else {
              await db.insert(marketingRecipients).values(recipientRow);
            }
          } else if (tableName === 'marketingUnsubscribes') {
            await db.insert(marketingUnsubscribes).values(row as any).onConflictDoNothing();
          } else if (tableName === 'passwordResetTokens') {
            // Password reset tokens - just insert, skip on conflict (ephemeral data)
            await db.insert(passwordResetTokens).values(row as any).onConflictDoNothing();
          } else if (tableName === 'reviews') {
            // Reviews - check by id and upsert
            const reviewRow = row as any;
            const existing = await db.select().from(reviews).where(eq(reviews.id, reviewRow.id));
            if (existing.length > 0) {
              await db.update(reviews).set({
                customerName: reviewRow.customerName,
                rating: reviewRow.rating,
                comment: reviewRow.comment,
                platform: reviewRow.platform,
                avatarUrl: reviewRow.avatarUrl,
                verified: reviewRow.verified,
              }).where(eq(reviews.id, reviewRow.id));
              console.log(`Updated existing review: ${reviewRow.id}`);
            } else {
              await db.insert(reviews).values(reviewRow);
              console.log(`Inserted new review: ${reviewRow.id}`);
            }
          } else {
            // Fallback for any other tables
            await db.insert(tableConfig.table).values(row as any).onConflictDoNothing();
          }
          importedCount++;
        } catch (err: any) {
          const reason = describeImportError(err);
          const errorMsg = `Error in ${tableName} row ${i + 1}: ${reason}`;
          console.error(errorMsg);
          errors.push(errorMsg);
          if (importErrorMessages.length < 5) importErrorMessages.push(errorMsg);
          importErrors++;
        }
        
        processedRows++;
        emitProgress(
          (processedRows / totalRowsToImport) * 100,
          `Importing ${tableName}: ${i + 1}/${rows.length} rows`,
          tableName,
          rows.length,
          i + 1
        );
      }

      details[tableName] = importedCount;
      
      // Log summary for this table
      console.log(`=== Import summary for ${tableName}: ${importedCount}/${rows.length} rows imported ===`);
      if (errors.length > 0) {
        console.log(`Errors in ${tableName}:`, errors);
      }
    } catch (error: any) {
      const reason = describeImportError(error);
      const errorMsg = `Error importing table ${tableName}: ${reason}`;
      console.error(errorMsg);
      if (importErrorMessages.length < 5) importErrorMessages.push(errorMsg);
      importErrors++;
      details[tableName] = 0;
    }
  }
  
  // Log overall import summary
  console.log('=== Database Import Complete ===');
  console.log('Import details:', details);

  // Reload encryption key from database after import to ensure the imported key is used
  try {
    await reloadEncryptionKey();
  } catch (error: any) {
    const reason = describeImportError(error);
    const errorMsg = `Could not reload the database encryption key: ${reason}`;
    console.error(errorMsg);
    if (importErrorMessages.length < 5) importErrorMessages.push(errorMsg);
    importErrors++;
  }

  // Create detailed summary message
  const summaryParts = Object.entries(details).map(([table, count]) => `${table}: ${count}`);
  const summaryMessage = importErrors > 0
    ? `Import was incomplete: ${importErrors} error(s). ${summaryParts.join(', ')}`
    : `Import completed. ${summaryParts.join(', ')}`;

  onProgress({
    jobId,
    phase: importErrors > 0 ? 'error' : 'completed',
    percent: 100,
    message: importErrors > 0
      ? `${summaryMessage} ${importErrorMessages.join(' | ')}`
      : summaryMessage,
  });

  return {
    success: importErrors === 0,
    message: summaryMessage,
    details,
    errors: importErrorMessages,
  };
}

export function generateJobId(): string {
  return `backup-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

let scheduledBackupInterval: NodeJS.Timeout | null = null;
let scheduledBackupCallback: (() => Promise<void>) | null = null;

export function scheduleAutoBackup(intervalHours: number, callback: () => Promise<void>): void {
  if (scheduledBackupInterval) {
    clearInterval(scheduledBackupInterval);
  }
  
  if (intervalHours <= 0) {
    scheduledBackupInterval = null;
    scheduledBackupCallback = null;
    console.log('Auto backup disabled');
    return;
  }
  
  scheduledBackupCallback = callback;
  const intervalMs = intervalHours * 60 * 60 * 1000;
  
  scheduledBackupInterval = setInterval(async () => {
    console.log('Running scheduled backup...');
    try {
      if (scheduledBackupCallback) {
        await scheduledBackupCallback();
      }
    } catch (error) {
      console.error('Scheduled backup failed:', error);
    }
  }, intervalMs);
  
  console.log(`Auto backup scheduled every ${intervalHours} hours`);
}

export function getScheduledBackupStatus(): { enabled: boolean; intervalHours: number | null } {
  return {
    enabled: scheduledBackupInterval !== null,
    intervalHours: scheduledBackupInterval ? null : null,
  };
}

export function stopScheduledBackup(): void {
  if (scheduledBackupInterval) {
    clearInterval(scheduledBackupInterval);
    scheduledBackupInterval = null;
    scheduledBackupCallback = null;
  }
}
