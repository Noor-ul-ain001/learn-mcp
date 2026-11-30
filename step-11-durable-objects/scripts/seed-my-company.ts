// Demo company (org_demo) ka sales data meri apni company mein copy karta hai,
// taake sign-in kar ke tools mujhe data dikhayein. Dobara chalana safe hai (ON CONFLICT DO NOTHING).
//   npm run seed -- <orgId>
// orgId: apni company ka id, D1 se:
//   npx wrangler d1 execute AUTH_DB --remote --command "SELECT m.organizationId, u.email FROM member m JOIN user u ON u.id = m.userId"
import pg from "pg";

const orgId = process.argv[2];
if (!orgId || !process.env.OWNER_DATABASE_URL) {
  console.error("Usage: npm run seed -- <orgId>   (OWNER_DATABASE_URL from .env)");
  process.exit(1);
}
if (orgId === "org_demo") {
  console.error("Pick your own company, not the demo one.");
  process.exit(1);
}

// IDs har company mein naye bante hain, is liye rows natural keys (name, email, order_no) se jodi jati hain.
const steps: [string, string][] = [
  ["categories", `
    INSERT INTO categories (org_id, name)
    SELECT $1, name FROM categories WHERE org_id = 'org_demo'
    ON CONFLICT DO NOTHING`],
  ["products", `
    INSERT INTO products (org_id, category_id, name, list_price)
    SELECT $1, mine.category_id, p.name, p.list_price
    FROM products p
    JOIN categories demo ON demo.org_id = 'org_demo' AND demo.category_id = p.category_id
    JOIN categories mine ON mine.org_id = $1 AND mine.name = demo.name
    WHERE p.org_id = 'org_demo'
    ON CONFLICT DO NOTHING`],
  ["customers", `
    INSERT INTO customers (org_id, name, email, city)
    SELECT $1, name, email, city FROM customers WHERE org_id = 'org_demo'
    ON CONFLICT DO NOTHING`],
  ["orders", `
    INSERT INTO orders (org_id, order_no, customer_id, order_date)
    SELECT $1, o.order_no, mine.customer_id, o.order_date
    FROM orders o
    JOIN customers demo ON demo.org_id = 'org_demo' AND demo.customer_id = o.customer_id
    JOIN customers mine ON mine.org_id = $1 AND mine.email = demo.email
    WHERE o.org_id = 'org_demo'
    ORDER BY o.order_no
    ON CONFLICT DO NOTHING`],
  ["order_items", `
    INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
    SELECT $1, mo.order_id, i.line_no, mp.product_id, i.quantity, i.unit_price
    FROM order_items i
    JOIN orders   d_o ON d_o.org_id = 'org_demo' AND d_o.order_id = i.order_id
    JOIN orders   mo  ON mo.org_id = $1 AND mo.order_no = d_o.order_no
    JOIN products d_p ON d_p.org_id = 'org_demo' AND d_p.product_id = i.product_id
    JOIN products mp  ON mp.org_id = $1 AND mp.name = d_p.name
    WHERE i.org_id = 'org_demo'
    ON CONFLICT DO NOTHING`],
];

const db = new pg.Client({ connectionString: process.env.OWNER_DATABASE_URL });
await db.connect();
console.log(`Database host: ${new URL(process.env.OWNER_DATABASE_URL).hostname}`);
try {
  await db.query("BEGIN");
  for (const [table, sql] of steps) {
    const res = await db.query(sql, [orgId]);
    console.log(`${table.padEnd(12)} +${res.rowCount}`);
  }
  await db.query("COMMIT");
  console.log(`Seeded company ${orgId}.`);
} catch (err) {
  await db.query("ROLLBACK");
  console.error(`Seed failed, nothing changed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
