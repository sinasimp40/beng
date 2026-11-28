import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import { settings } from "@shared/schema";

/**
 * Removes persistent visitor IP data from application records.
 *
 * The orders column remains nullable for backward-compatible database
 * schemas, but all values are cleared and the application no longer writes to
 * it. Rate limiting continues to use an IP transiently in memory, which is
 * security behavior rather than admin tracking.
 */
export async function removePersistentIpTracking(): Promise<void> {
  let clearedOrderCount = 0;
  try {
    const clearedOrders = await db.execute(sql`
      UPDATE orders
      SET ip_address = NULL
      WHERE ip_address IS NOT NULL
      RETURNING id
    `);
    clearedOrderCount = clearedOrders.rowCount ?? 0;
  } catch (error: any) {
    // A freshly migrated database may already have removed the legacy column.
    // In that case there is nothing to clear from orders, but the Mirai log
    // cleanup below must still run.
    if (error?.code !== "42703") {
      console.error("[Privacy] Could not remove IP data from orders:", error);
    }
  }

  try {
    const [activitySetting] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, "mirai_activity_log"));

    let cleanedActivityEntries = 0;
    if (activitySetting?.value) {
      try {
        const activity: unknown = JSON.parse(activitySetting.value);
        if (Array.isArray(activity)) {
          const sanitized = activity.map(entry => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
            const copy = { ...(entry as Record<string, unknown>) };
            const hadIp = "ip" in copy || "ipAddress" in copy || "ip_address" in copy;
            delete copy.ip;
            delete copy.ipAddress;
            delete copy.ip_address;
            if (hadIp) cleanedActivityEntries += 1;
            return copy;
          });
          if (cleanedActivityEntries > 0) {
            await db.update(settings)
              .set({ value: JSON.stringify(sanitized) })
              .where(eq(settings.key, "mirai_activity_log"));
          }
        }
      } catch {
        // Preserve malformed legacy activity data; normal activity reads already
        // fail closed and will not expose it.
      }
    }

    if (clearedOrderCount > 0 || cleanedActivityEntries > 0) {
      console.log(`[Privacy] Removed stored IP data from ${clearedOrderCount} order(s) and ${cleanedActivityEntries} Mirai activity entr${cleanedActivityEntries === 1 ? "y" : "ies"}.`);
    }
  } catch (error) {
    console.error("[Privacy] Could not remove IP data from Mirai activity:", error);
  }
}
