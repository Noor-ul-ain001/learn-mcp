import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import { tenantFrom, tenantKey, type TenantContext, type WithAuth } from "./tenant";

// Each company's own settings (book lesson 19.11). The source of truth is the
// company_settings row in the company's database (shared or dedicated, under
// row-level security); Workers KV holds a copy under org:<orgId>:settings so
// most calls skip the database.
//
// KV is eventually consistent: a change is seen at once where it was made and
// within about a minute everywhere else. That is fine for settings, and it is
// why the TTL below is short and the key is deleted on every update.

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code of the company's costs and totals, such as PKR or USD."),
  deliveryReminderDays: z.number().int().min(1).max(14).describe("How many days a sent purchase order waits between delivery reminders."),
});
export type Settings = z.infer<typeof settingsSchema>;

/** What a company gets before a manager changes anything. */
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", deliveryReminderDays: 2 };

/** How long a cached copy may live, in seconds (KV's minimum is 60). */
const CACHE_TTL_SECONDS = 300;

/** The one KV key for a company's settings. Built with the tenant helper, never by hand. */
export function settingsKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "settings");
}

interface SettingsRow extends Record<string, unknown> {
  currency: string;
  delivery_reminder_days: number;
}

const fromRow = (row: SettingsRow): Settings => ({ currency: row.currency, deliveryReminderDays: Number(row.delivery_reminder_days) });

/** Reads the company's settings: the KV copy if there is a valid one, else the database (then caches it). */
export async function readSettings(ctx: WithAuth): Promise<{ settings: Settings; source: "cache" | "database" }> {
  const tenant = tenantFrom(ctx);
  const key = settingsKey(tenant);

  // A copy that doesn't match the schema (an old shape, a bad write) is
  // ignored rather than trusted.
  const cached = settingsSchema.safeParse(await env.TENANT_CACHE.get(key, "json").catch(() => null));
  if (cached.success) return { settings: cached.data, source: "cache" };

  const rows = await forTenant(ctx, (query, caller) =>
    query<SettingsRow>(
      "select currency, delivery_reminder_days from company_settings where org_id = $1",
      [caller.orgId],
    ),
  );
  const row = rows[0];
  const settings: Settings = row ? fromRow(row) : DEFAULT_SETTINGS;
  await env.TENANT_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => {});
  return { settings, source: "database" };
}

/**
 * Saves a change to the company's settings in one transaction, then deletes
 * the cached copy so the next read loads the new values. The caller's role
 * is checked by the tool before this runs.
 */
export async function updateSettings(ctx: WithAuth, change: Partial<Settings>): Promise<Settings> {
  const tenant = tenantFrom(ctx);
  const saved = await forTenant(
    ctx,
    async (query, caller) => {
      // Start from what is stored (or the defaults), apply the change, and
      // upsert the whole row, so the row is always complete.
      const current = await query<SettingsRow>(
        "select currency, delivery_reminder_days from company_settings where org_id = $1 for update",
        [caller.orgId],
      );
      const base: Settings = current[0] ? fromRow(current[0]) : DEFAULT_SETTINGS;
      const next = settingsSchema.parse({ ...base, ...change });
      await query(
        `insert into company_settings (org_id, currency, delivery_reminder_days, updated_by)
         values ($1, $2, $3, $4)
         on conflict (org_id) do update
           set currency = excluded.currency,
               delivery_reminder_days = excluded.delivery_reminder_days,
               updated_at = now(),
               updated_by = excluded.updated_by`,
        [caller.orgId, next.currency, next.deliveryReminderDays, caller.userId],
      );
      return next;
    },
    { write: true },
  );
  // After the commit, not before: deleting first would let a read in between
  // cache the old row again.
  await env.TENANT_CACHE.delete(settingsKey(tenant)).catch(() => {});
  return saved;
}
