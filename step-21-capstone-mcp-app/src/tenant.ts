import { z } from "zod";
import { ORG_CLAIM, type Role } from "./auth";

// Tenant module: "kaun si company, kaun sa user, kya role, kaun sa tier" EK jagah, har request par ek dafa.
// Company sirf verified token se aati hai (user connect karte waqt chunta hai), kabhi tool input se nahi.
// Membership aur role har request par D1 se dobara parhe jaate hain: hataya gaya member ya demote hua
// admin agli hi call par apna haq kho deta hai, chahe token abhi expire na hua ho (book lesson 18.14).

export type Tier = "shared" | "enterprise";

export type TenantContext = Readonly<{
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** Enterprise company ke apne database ki Hyperdrive binding ka naam; shared ke liye null. Sirf tenant router (db.ts) parhta hai. */
  databaseBinding: string | null;
  /** Har request ka apna id: logs aur baad mein queue messages, Workflow runs aur events isi se jurte hain. */
  requestId: string;
}>;

export type TenantResult = { ok: true; ctx: TenantContext } | { ok: false; status: 401 | 403; message: string };

/** Member table ka role (Better Auth kai roles comma se likh sakta hai) -> SupplyLoop ke teen roles. */
export function toRole(raw: string): Role {
  const roles = raw.split(",").map((r) => r.trim());
  if (roles.includes("admin") || roles.includes("owner")) return "manager";
  if (roles.includes("finance")) return "finance";
  return "staff";
}

/**
 * Membership, role aur tier ek hi query mein. Koi row nahi = user is company ka member nahi.
 * tenant table mein row na ho to company "shared" tier par hai.
 */
type Found = { role: Role; tier: Tier; databaseBinding: string | null };

async function lookup(db: D1Database, orgId: string, userId: string): Promise<Found | null> {
  const row = await db
    .prepare(
      `SELECT m.role AS role, COALESCE(t.tier, 'shared') AS tier, t.databaseBinding AS databaseBinding
         FROM member m LEFT JOIN tenant t ON t.orgId = m.organizationId
        WHERE m.organizationId = ? AND m.userId = ?`,
    )
    .bind(orgId, userId)
    .first<{ role: string; tier: Tier; databaseBinding: string | null }>();
  return row ? { role: toRole(row.role), tier: row.tier, databaseBinding: row.databaseBinding ?? null } : null;
}

/** Verified token ke claims se tenant context. Token ka signature, issuer, audience aur expiry pehle hi check ho chuke hain. */
export async function resolveTenant(db: D1Database, claims: Record<string, unknown>, requestId: string): Promise<TenantResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId) {
    return { ok: false, status: 401, message: "The access token has no user or company. Reconnect the connector." };
  }
  const found = await lookup(db, orgId, userId);
  if (!found) return { ok: false, status: 403, message: "You are no longer a member of this company. Ask an admin, or reconnect to a company you belong to." };
  return { ok: true, ctx: Object.freeze({ orgId, userId, requestId, ...found }) };
}

/** Cloudflare ka cf-ray har request ka unique id hai; local dev/tests mein woh nahi hota, to apna banao. */
export function requestIdOf(request: Request): string {
  return request.headers.get("cf-ray") ?? crypto.randomUUID();
}

// ───────────── Tenant-scoped names (har aane wala step inhi ko use karega) ─────────────

/**
 * Workers KV key jo hamesha company se shuru hoti hai: tenantKey(ctx, "settings") -> "org:<orgId>:settings".
 * Har hissa encode hota hai, taake koi hissa ":" daal kar doosri key ki shakal na bana sake.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  for (const p of parts) if (!p) throw new Error("tenantKey parts must not be empty");
  return ["org", ctx.orgId, ...parts.map(encodeURIComponent)].join(":");
}

/**
 * Durable Object ka naam, verified company aur user se (kabhi tool input se nahi).
 * "user": har user ka apna object (draft order, rate limit). "company": poori company ka ek object (quota).
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  return scope === "company" ? `org:${ctx.orgId}` : `org:${ctx.orgId}:user:${ctx.userId}`;
}

// ───────────── Tenant envelope: background kaam ke saath company aur user ─────────────

/** Queue message, Workflow params, task aur event ke saath jaane wala "kis ke liye" (steps 12-15). */
export const TenantEnvelope = z.object({
  orgId: z.string().min(1).max(100),
  userId: z.string().min(1).max(100),
  requestId: z.string().min(1).max(100),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

export function envelopeOf(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/**
 * Sirf company ka database (tier), user ke baghair. Background handler ko yeh tab chahiye jab user hata diya gaya ho
 * aur woh phir bhi us company ke database mein "refused" likhna chahe. Data ka koi haq is se nahi milta.
 */
export async function tenantOfOrg(db: D1Database, orgId: string): Promise<{ orgId: string; tier: Tier; databaseBinding: string | null }> {
  const row = await db.prepare(`SELECT tier, databaseBinding FROM tenant WHERE orgId = ?`).bind(orgId).first<{ tier: Tier; databaseBinding: string | null }>();
  return { orgId, tier: row?.tier ?? "shared", databaseBinding: row?.databaseBinding ?? null };
}

/**
 * Background handler envelope par bharosa nahi karta: kaam ke dauran user hata ya demote ho sakta hai.
 * Har zaroori kaam se pehle membership aur role database se dobara check karo. null = ruk jao, kuch mat karo.
 */
export async function recheckEnvelope(db: D1Database, raw: unknown): Promise<TenantContext | null> {
  const parsed = TenantEnvelope.safeParse(raw);
  if (!parsed.success) return null;
  const { orgId, userId, requestId } = parsed.data;
  const found = await lookup(db, orgId, userId);
  return found ? Object.freeze({ orgId, userId, requestId, ...found }) : null;
}
