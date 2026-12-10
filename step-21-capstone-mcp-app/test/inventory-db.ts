import { env } from "cloudflare:workers";
import { Client } from "pg";
import { SEED_STEPS } from "../db/seed-steps";

// Test-only writes to the local Postgres (PGlite, started by global-setup.ts),
// the same way scripts/seed-my-company.ts gives a real company its sample data.

export async function withOwner<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Copies the demo company's sample data into orgId, exactly like `npm run db:seed`. */
export async function seedCompany(orgId: string): Promise<void> {
  await withOwner(async (client) => {
    await client.query("BEGIN");
    for (const step of SEED_STEPS) await client.query(step.sql, step.usesTarget ? [orgId] : []);
    await client.query("COMMIT");
  });
}

/**
 * Adds a supplier and a product only this company has, both carrying
 * `marker`, so a test can look for the marker in another company's replies.
 * Returns the product's SKU.
 */
export async function addPrivateProduct(orgId: string, marker: string): Promise<string> {
  const sku = `PRIV-${Math.floor(Math.random() * 1e8)}`;
  await withOwner(async (client) => {
    await client.query("BEGIN");
    // PGlite's superuser skips row-level security, so no company is set.
    const supplier = await client.query<{ supplier_id: number }>(
      "insert into suppliers (org_id, name, email, lead_time_days, terms) values ($1, $2, null, 4, $3) returning supplier_id",
      [orgId, `${marker} Supplies`, `${marker} terms`],
    );
    const product = await client.query<{ product_id: number }>(
      "insert into products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id) values ($1, $2, $3, 'each', 99, 50, 100, $4) returning product_id",
      [orgId, sku, `${marker} Widget`, supplier.rows[0]!.supplier_id],
    );
    // A little stock, below the reorder point, so the product also shows as low.
    await client.query("insert into stock_movements (org_id, product_id, kind, quantity, note, recorded_by) values ($1, $2, 'count', 5, $3, 'test')", [orgId, product.rows[0]!.product_id, `${marker} count`]);
    await client.query("COMMIT");
  });
  return sku;
}
