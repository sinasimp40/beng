import { db } from "../db";
import { sql } from "drizzle-orm";

/** Add nullable customer tracking fields on existing installations. Never erase
 * historical customer records; administrators' tracking fields remain empty. */
export async function initializeVisitorTracking(): Promise<void> {
  await db.transaction(async tx => {
    // Multiple PM2 workers may start at once, including during deployment.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('buybit-visitor-tracking-v1'))`);
    await tx.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS ip_address text`);
    await tx.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS country text`);
    await tx.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at text`);
    await tx.execute(sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ip_address text`);
    await tx.execute(sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS country text`);
    await tx.execute(sql`ALTER TABLE credit_topups ADD COLUMN IF NOT EXISTS ip_address text`);
    await tx.execute(sql`ALTER TABLE credit_topups ADD COLUMN IF NOT EXISTS country text`);
    await tx.execute(sql`
      UPDATE credit_topups SET ip_address = NULL, country = NULL
      WHERE (ip_address IS NOT NULL OR country IS NOT NULL)
        AND EXISTS (SELECT 1 FROM users WHERE users.role = 'admin'
          AND (users.id = credit_topups.user_id OR lower(users.email) = lower(credit_topups.user_email)))
    `);
    await tx.execute(sql`
      UPDATE orders SET ip_address = NULL, country = NULL
      WHERE (ip_address IS NOT NULL OR country IS NOT NULL)
        AND EXISTS (SELECT 1 FROM users WHERE users.role = 'admin'
          AND (users.id = orders.user_id OR lower(users.email) = lower(orders.email)))
    `);
    await tx.execute(sql`UPDATE users SET ip_address = NULL, country = NULL, last_seen_at = NULL
      WHERE role = 'admin' AND (ip_address IS NOT NULL OR country IS NOT NULL OR last_seen_at IS NOT NULL)`);
  });
}
