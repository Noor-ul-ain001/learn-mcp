import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

// Company ke kaam: settings (Neon + KV cache), companies ki list, invite aur remove (D1, Better Auth ki tables).
// Har function sirf tenant context se company leta hai, kabhi tool input se nahi.

// ───────────── Settings ─────────────

export const CURRENCIES = ["PKR", "USD", "AED", "SAR", "GBP", "EUR"] as const;
export type Currency = (typeof CURRENCIES)[number];

export type CompanySettings = { currency: Currency; fiscalYearStartMonth: number; salesThreshold: number };

// Jab tak admin kuch na badle: Pakistan ke hisaab se (PKR, financial year July se), koi had nahi.
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 0 };

// KV eventually consistent hai (doosri jagah update ~60 second mein pohanchta hai), is liye cache thori der ka.
const CACHE_TTL_SECONDS = 300;

/** Settings: pehle KV (company ki apni key), na milein to Neon (RLS ke neeche) se, phir KV mein rakho. */
export async function getSettings(ctx: TenantContext): Promise<{ settings: CompanySettings; cached: boolean }> {
  const key = tenantKey(ctx, "settings");
  const hit = await env.CACHE.get<CompanySettings>(key, "json");
  if (hit) return { settings: hit, cached: true };

  const row = await forTenant(ctx, async (db) => {
    const r = await db.query<{ currency: Currency; fiscal_year_start_month: number; sales_threshold: string }>(
      `SELECT currency, fiscal_year_start_month, sales_threshold FROM company_settings WHERE org_id = $1`,
      [ctx.orgId],
    );
    return r.rows[0];
  });
  const settings: CompanySettings = row
    ? { currency: row.currency, fiscalYearStartMonth: row.fiscal_year_start_month, salesThreshold: Number(row.sales_threshold) }
    : DEFAULT_SETTINGS;
  await env.CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

/** Sirf admin (tool check karta hai). Upsert, phir cache ki key mitao taake agli read naya data laaye. */
export async function updateSettings(ctx: TenantContext, patch: Partial<CompanySettings>): Promise<CompanySettings> {
  const { settings: current } = await getSettings(ctx);
  const next: CompanySettings = { ...current, ...patch };
  await forTenant(ctx, (db) =>
    db.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
         sales_threshold = EXCLUDED.sales_threshold, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [ctx.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, ctx.userId],
    ),
  );
  await env.CACHE.delete(tenantKey(ctx, "settings"));
  return next;
}

// ───────────── Companies aur members (D1) ─────────────

export type MyCompany = { name: string; role: string; current: boolean };

/** Sirf is user ki apni memberships. Doosri companies ka naam tak nahi. */
export async function listMyCompanies(ctx: TenantContext): Promise<MyCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ? ORDER BY m.createdAt`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((r) => ({ name: r.name, role: r.role.split(",").includes("admin") ? "admin" : "member", current: r.id === ctx.orgId }));
}

export class MemberError extends Error {}

const INVITE_DAYS = 7;

/**
 * Invitation Better Auth ki "invitation" table mein. Jab yeh email agli dafa sign in kare (ya account banaye),
 * acceptPendingInvitations (auth.ts) use company ka member bana deta hai. Dobara invite = purani invitation naye
 * role aur nayi expiry ke saath.
 */
export async function inviteMember(ctx: TenantContext, email: string, role: "member" | "admin"): Promise<{ expiresAt: string }> {
  const already = await env.AUTH_DB.prepare(
    `SELECT 1 FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first();
  if (already) throw new MemberError(`${email} is already a member of your company.`);

  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITE_DAYS * 86_400_000).toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`DELETE FROM invitation WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'`).bind(ctx.orgId, email),
    env.AUTH_DB.prepare(
      `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    ).bind(crypto.randomUUID(), ctx.orgId, email, role, expiresAt, now.toISOString(), ctx.userId),
  ]);
  return { expiresAt };
}

/**
 * Member hatao (sirf is company se) aur us email ki pending invitations bhi. Aakhri admin nahi hat sakta,
 * warna company ka koi admin na bachta. Hatne wale ka token agli hi call par mana hota hai (resolveTenant).
 */
export async function removeMember(ctx: TenantContext, email: string): Promise<{ removed: boolean; invitationsCancelled: number }> {
  const target = await env.AUTH_DB.prepare(
    `SELECT m.id AS id, m.role AS role FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first<{ id: string; role: string }>();

  if (target?.role.split(",").includes("admin")) {
    const admins = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM member WHERE organizationId = ? AND (',' || role || ',') LIKE '%,admin,%'`)
      .bind(ctx.orgId)
      .first<{ n: number }>();
    if ((admins?.n ?? 0) <= 1) throw new MemberError(`${email} is the company's only admin. Make someone else an admin first.`);
  }

  const [, cancelled] = await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`).bind(target?.id ?? "", ctx.orgId),
    env.AUTH_DB.prepare(`DELETE FROM invitation WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'`).bind(ctx.orgId, email),
  ]);
  return { removed: !!target, invitationsCancelled: cancelled.meta.changes ?? 0 };
}
