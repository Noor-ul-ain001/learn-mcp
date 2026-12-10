import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// The tenant module: who is calling, for which company, with which rights,
// and where that company's data lives. Resolved ONCE per request by
// src/mcp-auth.ts (from the verified token plus the sign-in database) and read
// by every tool, resource and prompt handler with tenantFrom(ctx).
//
// Nothing here ever comes from tool input. The company is the one the user
// picked when they connected, carried in the signed token; the role and tier
// are read from the database on this very request, so a removal, a demotion
// or a move to a dedicated database takes effect on the next call.
//
// The helpers below (tenantKey, tenantObjectName, tenantEnvelope) are how
// every later step names what it stores or sends: KV keys, Durable Objects,
// queue messages, Workflow runs, tasks and events all start with the company.

export const roleSchema = z.enum(["admin", "member"]);
export type Role = z.infer<typeof roleSchema>;

/**
 * Where a company's business data lives (TENANCY.md):
 * - shared:    the shared Neon database, kept apart by row-level security
 * - dedicated: the company's own Neon database, behind its own Hyperdrive config
 */
export const tierSchema = z.enum(["shared", "dedicated"]);
export type Tier = z.infer<typeof tierSchema>;

/**
 * Dedicated databases are reached through Hyperdrive bindings named
 * TENANT_DB_<NAME>. The prefix keeps the router from ever being pointed at an
 * unrelated binding (the sign-in database, a KV namespace) by a bad row.
 */
export const DEDICATED_BINDING = /^TENANT_DB_[A-Z0-9_]{1,40}$/;

const ID = z.string().min(1).max(128);

export const tenantContextSchema = z
  .object({
    /** The company chosen when the user connected (the token's org_id). */
    orgId: ID,
    /** The signed-in user (the token's sub). */
    userId: ID,
    /** The user's role in that company, read from the membership table on this request. */
    role: roleSchema,
    /** Where the company's data lives, read from the tenant table on this request. */
    tier: tierSchema,
    /** The Hyperdrive binding of a dedicated company's database; null for shared. */
    database: z.string().regex(DEDICATED_BINDING).nullable(),
    /** One ID per /mcp request, for logs and for the envelope of any work it starts. */
    requestId: ID,
  })
  .refine((t) => (t.tier === "dedicated") === (t.database !== null), {
    message: "A dedicated company needs a database binding, and a shared one must not have one.",
  });
export type TenantContext = z.infer<typeof tenantContextSchema>;

/** The part of a handler's context that carries the verified token. */
export type WithAuth = { http?: { authInfo?: AuthInfo } };

/**
 * The tenant of the current request. Throws if /mcp was reached without the
 * guard in src/mcp-auth.ts, which would be a server bug, never a user error.
 */
export function tenantFrom(ctx: WithAuth): TenantContext {
  const parsed = tenantContextSchema.safeParse(ctx.http?.authInfo?.extra?.tenant);
  if (!parsed.success) throw new Error("No verified tenant on this request: /mcp must be wrapped by createMcpGuard().");
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Names that carry the company.

/**
 * One part of a key. Each part is percent-encoded, so a part can never
 * contain ":" and pretend to be another company's prefix: tenantKey(a, "x:org:b")
 * gives "org:a:x%3Aorg%3Ab", not "org:a:x:org:b".
 */
function keyPart(part: string): string {
  if (part.length === 0) throw new Error("A tenant key part can't be empty.");
  return encodeURIComponent(part);
}

/**
 * A KV key (or cache key, or log prefix) inside the caller's company:
 * tenantKey(t, "settings") is "org:<orgId>:settings". Every key this server
 * writes is built here, so two companies can never share an entry.
 */
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: [string, ...string[]]): string {
  return ["org", keyPart(tenant.orgId), ...parts.map(keyPart)].join(":");
}

/**
 * A Durable Object name (step 11 on). Per-user state is named
 * "org:<orgId>:user:<userId>"; company-wide state (a quota, a rate limit for
 * the whole company) is "org:<orgId>". Always from the verified tenant.
 */
export function tenantObjectName(tenant: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  return scope === "company" ? tenantKey(tenant, "company") : tenantKey(tenant, "user", tenant.userId);
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to
 * 15): the company and user it was started for, and the request that
 * started it. The handler that receives it re-checks the user's CURRENT
 * membership and role before any consequential action, because rights can
 * change between the request and the work (see AGENTS.md, "Authority at run
 * time"). The role is deliberately not in it, so nobody is tempted to trust a
 * stale copy.
 */
export const tenantEnvelopeSchema = z.object({
  orgId: ID,
  userId: ID,
  requestId: ID,
});
export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

/** The envelope for work started by this request. */
export function tenantEnvelope(tenant: TenantContext): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}

// ---------------------------------------------------------------------------
// Membership: the one query that decides who may do what.

export interface Membership {
  role: Role;
  tier: Tier;
  database: string | null;
}

/**
 * The user's CURRENT membership in a company, and where that company's data
 * lives, in one query against the sign-in database. Null when the user is not
 * (or no longer) a member. Used by the /mcp guard on every request, and by
 * background handlers to re-check an envelope before acting (steps 12 on).
 *
 * Better Auth stores several roles as "a,b"; owner counts as admin. A company
 * with no row in "tenant" is on the shared tier.
 */
export async function currentMembership(db: D1Database, userId: string, orgId: string): Promise<Membership | null> {
  const row = await db
    .prepare(
      `SELECT m."role" AS role, t."tier" AS tier, t."database_binding" AS database
         FROM "member" m
         LEFT JOIN "tenant" t ON t."org_id" = m."organizationId"
        WHERE m."userId" = ? AND m."organizationId" = ?`,
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; database: string | null }>();
  if (!row) return null;
  const roles = row.role.split(",").map((r) => r.trim());
  const role: Role = roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  return { role, tier, database: tier === "dedicated" ? row.database : null };
}

/**
 * Where a company's data lives, whatever the user's membership: for
 * background work that must still write to the company after its user was
 * removed (marking an import refused, step 12). Null if the company is gone.
 */
export async function companyPlacement(db: D1Database, orgId: string): Promise<Omit<Membership, "role"> | null> {
  const org = await db.prepare('SELECT "id" FROM "organization" WHERE "id" = ?').bind(orgId).first<{ id: string }>();
  if (!org) return null;
  const row = await db.prepare('SELECT "tier" AS tier, "database_binding" AS database FROM "tenant" WHERE "org_id" = ?').bind(orgId).first<{ tier: string; database: string | null }>();
  const tier: Tier = row?.tier === "dedicated" ? "dedicated" : "shared";
  return { tier, database: tier === "dedicated" ? (row?.database ?? null) : null };
}
