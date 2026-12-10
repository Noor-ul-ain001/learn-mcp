import { env } from "cloudflare:workers";
import { Client } from "pg";
import { CONNECTOR_ROLE } from "../src/db";

// Direct connections to the test Postgres (PGlite) for checks that go around
// the Worker. PGlite logs everyone in as its superuser, which bypasses
// row-level security, so "as the owner" here also means "with every policy
// skipped": the query check (query-check.test.ts) relies on that.

/**
 * Runs `work` on its own connection as the superuser, then closes it.
 * `database` defaults to the shared test database.
 */
export async function asSuperuser<T>(work: (client: Client) => Promise<T>, database = env.TEST_OWNER_DATABASE_URL): Promise<T> {
  const client = new Client({ connectionString: database });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Runs `work` as the connector role, exactly as forTenant() does (the role,
 * then the company, local to one transaction), and always rolls back, so a
 * check can try writes without leaving anything behind. orgId null means "no
 * company set", like a query outside forTenant().
 */
export async function asConnector<T>(orgId: string | null, work: (client: Client) => Promise<T>, database?: string): Promise<T> {
  return asSuperuser(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${CONNECTOR_ROLE}`);
      if (orgId !== null) await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      return await work(client);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  }, database);
}

/**
 * Runs one statement inside a savepoint, so a refused statement doesn't abort
 * the rest of the transaction. Returns the affected row count, or the
 * Postgres error code if it was refused.
 */
export async function attempt(client: Client, sql: string, params: unknown[] = []): Promise<{ rows: number } | { refused: string }> {
  await client.query("SAVEPOINT attempt");
  try {
    const result = await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT attempt");
    return { rows: result.rowCount ?? 0 };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return { refused: (error as { code?: string }).code ?? "error" };
  }
}

/** The five sales tables, every one with org_id, row-level security and seeded rows. */
export const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;
export type BusinessTable = (typeof BUSINESS_TABLES)[number];

/** Every table that holds a company's data: the sales tables, its settings (0008), its policies (0009), its playbook (0011), its imports (0013) and its reports (0014). */
export const TENANT_TABLES = [...BUSINESS_TABLES, "company_settings", "policy_documents", "policy_passages", "company_playbook", "imports", "import_rows", "sales_reports", "event_outbox", "event_subscribers", "tool_audit", "company_plan", "checkout_session", "stripe_event"] as const;

/**
 * Step 20: the one table with an org_id that is deliberately NOT under forced
 * row-level security: billing_lookup, the Stripe webhook's narrow index from a
 * Stripe id to a company (db/migrations/0018). Its own test pins exactly what
 * it allows.
 */
export const ROUTING_TABLES = ["billing_lookup"] as const;
