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
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code of the company's prices and totals, such as PKR or USD."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("The month the financial year starts: 1 is January, 7 is July."),
  salesThreshold: z.number().min(0).describe("Orders at or above this total, in the company's currency, count as large orders."),
  // Step 15: the monthly total that sends the sales.threshold_reached event.
  // It has a default, so a cached copy from before step 15 still reads.
  monthlySalesTarget: z.number().min(0).default(1_000_000).describe("When a month's sales total reaches this, in the company's currency, the sales.threshold_reached event is sent."),
});
export type Settings = z.infer<typeof settingsSchema>;

/** What a company gets before an admin changes anything. */
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 100_000, monthlySalesTarget: 1_000_000 };

/** How long a cached copy may live, in seconds (KV's minimum is 60). */
const CACHE_TTL_SECONDS = 300;

/** The one KV key for a company's settings. Built with the tenant helper, never by hand. */
export function settingsKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "settings");
}

interface SettingsRow extends Record<string, unknown> {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string | number;
  monthly_sales_target: string | number;
}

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
      "select currency, fiscal_year_start_month, sales_threshold, monthly_sales_target from company_settings where org_id = $1",
      [caller.orgId],
    ),
  );
  const row = rows[0];
  const settings: Settings = row
    ? {
        currency: row.currency,
        fiscalYearStartMonth: Number(row.fiscal_year_start_month),
        salesThreshold: Number(row.sales_threshold),
        monthlySalesTarget: Number(row.monthly_sales_target),
      }
    : DEFAULT_SETTINGS;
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
        "select currency, fiscal_year_start_month, sales_threshold, monthly_sales_target from company_settings where org_id = $1 for update",
        [caller.orgId],
      );
      const base: Settings = current[0]
        ? {
            currency: current[0].currency,
            fiscalYearStartMonth: Number(current[0].fiscal_year_start_month),
            salesThreshold: Number(current[0].sales_threshold),
            monthlySalesTarget: Number(current[0].monthly_sales_target),
          }
        : DEFAULT_SETTINGS;
      const next = settingsSchema.parse({ ...base, ...change });
      await query(
        `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_by)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (org_id) do update
           set currency = excluded.currency,
               fiscal_year_start_month = excluded.fiscal_year_start_month,
               sales_threshold = excluded.sales_threshold,
               monthly_sales_target = excluded.monthly_sales_target,
               updated_at = now(),
               updated_by = excluded.updated_by`,
        [caller.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, next.monthlySalesTarget, caller.userId],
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
