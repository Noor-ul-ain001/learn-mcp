import { env } from "cloudflare:workers";
import { Client } from "pg";
import { callerFrom, type Caller, type WithAuth } from "./caller";

// The business database (Neon Postgres). D1 stays for sign-in data only.
//
// The Worker reaches Neon only through Hyperdrive (the HYPERDRIVE binding) and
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
 * Tools still filter by org_id themselves (`caller.orgId`, passed to `work`):
 * the policies are the safety net, not the only filter. See NOTES.md for why
 * both are needed and which test catches a missing one.
 */
export async function forTenant<T>(
  ctx: WithAuth,
  work: (query: TenantQuery, caller: Caller) => Promise<T>,
  options: ForTenantOptions = {},
): Promise<T> {
  // Throws (a server bug, not a user error) if /mcp wasn't behind the auth guard.
  const caller = callerFrom(ctx);

  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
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
    if (error instanceof DatabaseError || error instanceof ToolInputError) throw error;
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
