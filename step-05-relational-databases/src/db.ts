import { env } from "cloudflare:workers";
import { Client } from "pg";

// The business database (Neon Postgres). D1 stays for sign-in data only.
//
// One connection per call, opened and closed inside the request: a Worker
// must not keep a connection (or any request data) in module scope between
// requests. Step 6 puts Hyperdrive in front, which pools connections for us.

/** A query function bound to one read-only transaction. */
export type ReadQuery = <Row extends Record<string, unknown>>(sql: string, params: unknown[]) => Promise<Row[]>;

/** Thrown when the database can't be reached or a query fails. Tools turn it into a readable error. */
export class DatabaseUnavailable extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "DatabaseUnavailable";
  }
}

/**
 * Runs `work` in a READ ONLY transaction with a 5-second statement limit, then
 * closes the connection. Read-only is a second lock on the door: even a wrong
 * query in a tool can't change data, because Postgres refuses any write
 * inside it.
 *
 * Every query must filter by the caller's org_id, passed as a parameter. Step
 * 6 adds row-level security so the database enforces that too.
 */
export async function readOnly<T>(work: (query: ReadQuery) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  // Without a listener a dropped connection is an unhandled error event that
  // can take the request down; with one it is logged and the query fails.
  client.on("error", (error) => {
    console.error(JSON.stringify({ event: "postgres_connection_error", message: error.message }));
  });

  try {
    await client.connect();
  } catch (error) {
    throw new DatabaseUnavailable(error);
  }
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const query: ReadQuery = async (sql, params) => (await client.query(sql, params)).rows;
    const result = await work(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error instanceof DatabaseUnavailable ? error : new DatabaseUnavailable(error);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Postgres numeric and bigint arrive as strings; turn one into a number for JSON. */
export function toNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}
