import { env } from "cloudflare:workers";
import { Client } from "pg";
import { DEDICATED_BINDING, tenantFrom, type TenantContext, type WithAuth } from "./tenant";
import { inSpan } from "./observability/trace";

// The business database (Neon Postgres). D1 stays for sign-in data only.
//
// Two tiers (TENANCY.md): most companies share one database, kept apart by
// row-level security; an enterprise company has its own database. The tenant
// router below is the only code that knows which is which. Tools call
// forTenant() and get the same query function either way.
//
// The Worker reaches Neon only through Hyperdrive (the HYPERDRIVE binding for
// the shared database, a TENANT_DB_<NAME> binding per dedicated one) and
// holds no connection string of its own. One connection per call, opened and
// closed inside the request: a Worker must not keep a connection (or any
// request data) in module scope between requests. Opening one is cheap here,
// because Hyperdrive keeps a pool of real connections to Neon near the
// database and hands this request one of them.
//
// forTenant() is the ONLY way tools reach the database. It is the one place
// that opens a transaction and sets the company, so no tool can forget to.

/** The least-privilege role every query runs as (db/migrations/0006). */
export const CONNECTOR_ROLE = "stockroom_app";

/** A query function bound to one company's transaction. */
export type TenantQuery = <Row extends Record<string, unknown>>(sql: string, params: unknown[]) => Promise<Row[]>;

/**
 * Thrown when the database can't be reached or a query fails. It keeps only
 * Postgres's error code and constraint name, never the message: Postgres puts
 * row values in some messages ('invalid input syntax for type integer: "…"'),
 * and those must not reach logs or the model.
 */
export class DatabaseError extends Error {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
  constructor(cause: unknown) {
    const pg = (cause ?? {}) as { code?: unknown; constraint?: unknown };
    const code = typeof pg.code === "string" ? pg.code : undefined;
    super(code ? `Postgres error ${code}` : "Database unavailable");
    this.name = "DatabaseError";
    this.code = code;
    this.constraint = typeof pg.constraint === "string" ? pg.constraint : undefined;
  }
}

/**
 * Thrown when a dedicated company's database binding is missing. The router
 * never falls back to the shared database: a company that pays for its own
 * database must never have its rows written into the shared one.
 */
export class TenantDatabaseMissing extends Error {
  constructor() {
    super("This company's dedicated database is not configured on this server.");
    this.name = "TenantDatabaseMissing";
  }
}

/**
 * The tenant router: the Hyperdrive connection string for this company's
 * database. Shared-tier companies get the shared database; a dedicated one
 * gets the binding named in its tenant row, which must look like
 * TENANT_DB_<NAME> and be a Hyperdrive binding on this Worker.
 */
export function connectionStringFor(tenant: Pick<TenantContext, "tier" | "database">): string {
  if (tenant.tier === "shared") return env.HYPERDRIVE.connectionString;
  const name = tenant.database ?? "";
  const binding = DEDICATED_BINDING.test(name) ? (env as unknown as Record<string, unknown>)[name] : undefined;
  const connectionString = (binding as Partial<Hyperdrive> | undefined)?.connectionString;
  if (typeof connectionString !== "string" || connectionString.length === 0) throw new TenantDatabaseMissing();
  return connectionString;
}

export interface ForTenantOptions {
  /** Allow writes. Without it the transaction is READ ONLY. */
  write?: boolean;
}

/**
 * Runs `work` in one transaction for the caller's company, then commits and
 * closes the connection. Inside it:
 *
 * - SET LOCAL ROLE stockroom_app: every query runs as the connector role,
 *   which has no BYPASSRLS, so the row-level security policies apply.
 * - set_config('app.tenant_id', $1, true): the company from the VERIFIED
 *   token (never from tool input), as a parameter, local to this transaction.
 *   The policies compare every row's org_id with it. Because it is local, the
 *   next request that gets this pooled connection from Hyperdrive starts with
 *   no company at all, and sees nothing until it sets its own.
 * - READ ONLY unless `write` is set: a second lock, so a read tool can't
 *   change data even with a wrong query.
 *
 * The same three locks hold on a dedicated database: it has the same
 * migrations, the same connector role and the same policies, so one wrong
 * row in the tenant table can't show a company another company's rows.
 *
 * Tools still filter by org_id themselves (`caller.orgId`, passed to `work`):
 * the policies are the safety net, not the only filter. See NOTES.md for why
 * both are needed and which test catches a missing one.
 */
export async function forTenant<T>(
  ctx: WithAuth,
  work: (query: TenantQuery, caller: TenantContext) => Promise<T>,
  options: ForTenantOptions = {},
): Promise<T> {
  // Throws (a server bug, not a user error) if /mcp wasn't behind the auth guard.
  return withTenant(tenantFrom(ctx), work, options);
}

/**
 * The same transaction for work that has no /mcp request behind it: a queue
 * consumer (step 12) or a Workflow step. The caller must build `caller` from
 * a tenant envelope AND a fresh currentMembership() check, never from the
 * message alone; see src/imports/consumer.ts.
 */
export async function withTenant<T>(
  caller: TenantContext,
  work: (query: TenantQuery, caller: TenantContext) => Promise<T>,
  options: ForTenantOptions = {},
): Promise<T> {
  // Step 17: one span per transaction, so a slow request shows whether the
  // time went to Postgres, and on which tier.
  return inSpan("postgres.transaction", { "stockroom.org": caller.orgId, "stockroom.tier": caller.tier, "db.write": options.write === true }, () => runTransaction(caller, work, options));
}

async function runTransaction<T>(
  caller: TenantContext,
  work: (query: TenantQuery, caller: TenantContext) => Promise<T>,
  options: ForTenantOptions,
): Promise<T> {
  // The router: shared database or this company's own. Throws
  // TenantDatabaseMissing rather than ever falling back to the shared one.
  const client = new Client({ connectionString: connectionStringFor(caller) });
  // Without a listener a dropped connection is an unhandled error event that
  // can take the request down; with one it is logged and the query fails.
  client.on("error", (error) => {
    console.error(JSON.stringify({ event: "postgres_connection_error", code: (error as { code?: string }).code ?? null }));
  });

  try {
    await client.connect();
  } catch (error) {
    throw new DatabaseError(error);
  }
  try {
    await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
    // Hyperdrive already logs in as stockroom_app, so in production this
    // changes nothing. It is a second lock: if the Hyperdrive config were ever
    // made with the owner's credentials, the owner isn't a member of
    // stockroom_app, so this fails and no query runs with the owner's rights.
    await client.query(`SET LOCAL ROLE ${CONNECTOR_ROLE}`);
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("select set_config('app.tenant_id', $1, true)", [caller.orgId]);

    const query: TenantQuery = async (sql, params) => (await client.query(sql, params)).rows;
    const result = await work(query, caller);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    // An error the tool threw on purpose (for example "customer not found")
    // passes through; anything from Postgres becomes a DatabaseError.
    if (error instanceof DatabaseError || error instanceof ToolInputError || error instanceof TenantDatabaseMissing) throw error;
    throw new DatabaseError(error);
  } finally {
    await client.end().catch(() => {});
  }
}

export type BillingLookupKind = "checkout_session" | "subscription";

/**
 * Step 20: the Stripe webhook's ONE narrow lookup. A webhook has no signed-in
 * user, so no company is set and row-level security hides every billing row.
 * This asks each database (the shared one, then each dedicated one bound to
 * this Worker) a single question through billing_company_for() (migration
 * 0018): which company owns this exact Checkout session or subscription id?
 * It returns only that company id, and which database answered, so the
 * webhook can check the company really lives there before it changes
 * anything (through withTenant, like every other write).
 *
 * No company is set and nothing else is readable: the function takes one
 * exact id and returns one column.
 */
export async function findBillingCompany(kind: BillingLookupKind, stripeId: string): Promise<{ orgId: string; database: string | null } | null> {
  const targets: Array<{ database: string | null; connectionString: string }> = [{ database: null, connectionString: env.HYPERDRIVE.connectionString }];
  for (const [name, value] of Object.entries(env as unknown as Record<string, unknown>)) {
    const cs = (value as Partial<Hyperdrive> | undefined)?.connectionString;
    if (DEDICATED_BINDING.test(name) && typeof cs === "string" && cs.length > 0) targets.push({ database: name, connectionString: cs });
  }
  for (const target of targets) {
    const client = new Client({ connectionString: target.connectionString });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL ROLE ${CONNECTOR_ROLE}`);
      const { rows } = await client.query<{ org_id: string | null }>("select billing_company_for($1, $2) as org_id", [kind, stripeId]);
      await client.query("COMMIT");
      const orgId = rows[0]?.org_id;
      if (orgId) return { orgId, database: target.database };
    } catch (error) {
      throw new DatabaseError(error);
    } finally {
      await client.end().catch(() => {});
    }
  }
  return null;
}

/**
 * Step 20: the public plan catalogue (billing_plan: names, prices, units), for
 * the /billing/plans page. It is the same for everyone and holds no company
 * data, so it is read with no company set, as the connector role, READ ONLY,
 * from the shared database. Nothing else is readable this way.
 */
export async function readPlanCatalogue(): Promise<Array<{ plan_id: string; name: string; monthly_units: number; price_usd_cents: number; features: string[] }>> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL ROLE ${CONNECTOR_ROLE}`);
    const { rows } = await client.query("select plan_id, name, monthly_units, price_usd_cents, features from billing_plan order by price_usd_cents");
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    throw new DatabaseError(error);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Thrown inside forTenant() by a tool to roll the transaction back and tell
 * the model what to fix. Its message is written for the model, and never
 * contains another company's data.
 */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

/** Postgres numeric and bigint arrive as strings; turn one into a number for JSON. */
export function toNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}
