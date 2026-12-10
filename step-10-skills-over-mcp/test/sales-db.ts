import { env } from "cloudflare:workers";
import { Client } from "pg";
import { SEED_STEPS } from "../db/seed-steps";

// Test-only writes to the local Postgres (PGlite, started by global-setup.ts).
// The server itself only ever reads; the tests need a way to give a company
// its sample data, the same way scripts/seed-my-company.ts does for a real one.

// `database` picks which test database: the shared one (default) or the
// enterprise company's own (env.TEST_ENTERPRISE_OWNER_DATABASE_URL).
async function withClient<T>(work: (client: Client) => Promise<T>, database = env.TEST_OWNER_DATABASE_URL): Promise<T> {
  const client = new Client({ connectionString: database });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Copies the demo company's sample data into orgId, exactly like `npm run db:seed`. */
export async function seedCompany(orgId: string, database?: string): Promise<void> {
  await withClient(async (client) => {
    await client.query("BEGIN");
    for (const step of SEED_STEPS) await client.query(step.sql, step.usesTarget ? [orgId] : []);
    await client.query("COMMIT");
  }, database);
}

/**
 * Adds one customer with one order of one line to orgId, so a test can look
 * for it elsewhere. Returns the order number.
 */
export async function addPrivateOrder(orgId: string, customerName: string, database?: string): Promise<string> {
  const orderNo = `T-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  return withClient(async (client) => {
    await client.query("BEGIN");
    // Row-level security is forced, and PGlite's superuser skips it, so
    // these inserts need no company set.
    const customer = await client.query<{ customer_id: number }>(
      `insert into customers (org_id, name, email, city) values ($1, $2, $3, 'Testabad') returning customer_id`,
      [orgId, customerName, `${customerName.toLowerCase().replace(/\W+/g, ".")}@example.test`],
    );
    const product = await client.query<{ product_id: number }>(
      `select product_id from products where org_id = $1 order by product_id limit 1`,
      [orgId],
    );
    const order = await client.query<{ order_id: number }>(
      `insert into orders (org_id, order_no, customer_id, order_date)
       values ($1, $2, $3, current_date) returning order_id`,
      [orgId, orderNo, customer.rows[0]!.customer_id],
    );
    await client.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2, 1, $3, 1000, 99)`,
      [orgId, order.rows[0]!.order_id, product.rows[0]!.product_id],
    );
    await client.query("COMMIT");
    return orderNo;
  }, database);
}
