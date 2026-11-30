// DATA MATRIX (book lesson 19.12): do companies, Alpha aur Bravo, har ek ka apna pehchana ja sakne wala data.
// Hum Alpha ban kar HAR tool aur HAR table chhoote hain, aur check karte hain ke Bravo ka ek bhi nishaan na mile
// aur Alpha ka data poora mile.
//
// Yeh do dafa chalta hai (npm test dono chalata hai):
//   1. Normal:    Worker ka HYPERDRIVE = stockroom_app (RLS ke neeche). Database layer ko parakhta hai.
//   2. App layer: `vitest run --mode app-layer`, HYPERDRIVE = owner (BYPASSRLS). Ab RLS madad nahi karta, is liye
//                 sirf hamara code (WHERE org_id = $1) company alag rakhta hai. Tool tests dono dafa pass hone chahiyein:
//                 dono deewaren alag alag khadi hon (defense in depth).
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES, COMPARISON_NAMES } from "../src/sales";
import { asOwner, deleteCompanyData, orgOf, signUpAndConnect, tool } from "./helpers";

const TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

let alpha: { token: string; org: string };
let bravo: { token: string; org: string };

/** Har company ka ek ek row har table mein, naam mein company ka naam, taake leak fauran dikhe. */
async function seedCompany(org: string, name: "Alpha" | "Bravo", price: number) {
  await asOwner(async (db) => {
    const cat = await db.query(`INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id`, [org, `${name} Category`]);
    const prod = await db.query(`INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, $4) RETURNING product_id`, [org, cat.rows[0].category_id, `${name} Product`, price]);
    const cust = await db.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id`, [org, `${name} Customer`, `${name.toLowerCase()}@example.com`, `${name} City`]);
    const ord = await db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-01') RETURNING order_id`, [org, `${name[0]}-1`, cust.rows[0].customer_id]);
    await db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 1, $4)`, [org, ord.rows[0].order_id, prod.rows[0].product_id, price]);
  });
}

beforeAll(async () => {
  const a = await signUpAndConnect("Alpha");
  const b = await signUpAndConnect("Bravo");
  alpha = { token: a.token, org: await orgOf(a.userId) };
  bravo = { token: b.token, org: await orgOf(b.userId) };
  await seedCompany(alpha.org, "Alpha", 100);
  await seedCompany(bravo.org, "Bravo", 700);
}, 60_000);

afterAll(async () => {
  await deleteCompanyData(alpha.org);
  await deleteCompanyData(bravo.org);
}, 60_000);

/** Jawab mein Bravo ka koi nishaan na ho (naam, email, city, order number ya 700 wali price). */
function expectNoBravo(result: unknown) {
  const json = JSON.stringify(result);
  expect(json).not.toMatch(/Bravo|bravo@|B-1/);
}

describe("data matrix: every tool, acting as Alpha", () => {
  it("describe_schema counts only Alpha's rows", async () => {
    const res = await tool(alpha.token, "describe_schema", {});
    for (const t of res.structuredContent.tables) expect(t.rowsInYourCompany, t.table).toBe(1);
  });

  it.each(QUESTION_NAMES)("answer_business_question %s shows nothing of Bravo", async (question) => {
    const res = await tool(alpha.token, "answer_business_question", { question });
    expect(res.isError).toBeFalsy();
    expectNoBravo(res);
  });

  it("answer_business_question best_customers shows Alpha's own customer", async () => {
    const res = await tool(alpha.token, "answer_business_question", { question: "best_customers" });
    expect(res.structuredContent.rows).toEqual([expect.objectContaining({ customer: "Alpha Customer", revenue: 100 })]);
  });

  it.each(COMPARISON_NAMES)("compare_designs %s: the normalized side is Alpha's only", async (comparison) => {
    const res = await tool(alpha.token, "compare_designs", { comparison });
    expectNoBravo(res.structuredContent.normalized);
  });

  it("list_orders returns Alpha's one order", async () => {
    const res = await tool(alpha.token, "list_orders", {});
    expect(res.structuredContent.orders).toEqual([expect.objectContaining({ orderNo: "A-1", customer: "Alpha Customer", total: 100 })]);
  });

  it.each(["month", "product", "customer"])("get_sales_summary by %s totals Alpha only", async (group_by) => {
    const res = await tool(alpha.token, "get_sales_summary", { group_by });
    expectNoBravo(res);
    expect(res.structuredContent.total).toEqual({ revenue: 100, orders: 1 });
  });

  it("filtering by Bravo's customer looks exactly like a customer that doesn't exist", async () => {
    const bravos = await tool(alpha.token, "list_orders", { customer: "Bravo Customer" });
    const nobody = await tool(alpha.token, "list_orders", { customer: "Nobody At All" });
    expect(bravos.content[0].text).toBe(nobody.content[0].text);
  });

  it("create_order can't use Bravo's product or customer, and says so like any unknown name", async () => {
    const product = await tool(alpha.token, "create_order", { customer: "Alpha Customer", items: [{ product: "Bravo Product", quantity: 1 }] });
    const missing = await tool(alpha.token, "create_order", { customer: "Alpha Customer", items: [{ product: "Zzz Product", quantity: 1 }] });
    expect(product.isError).toBe(true);
    expect(product.content[0].text.replace("Bravo Product", "X")).toBe(missing.content[0].text.replace("Zzz Product", "X"));
    const customer = await tool(alpha.token, "create_order", { customer: "Bravo Customer", items: [{ product: "Alpha Product", quantity: 1 }] });
    expect(customer.isError).toBe(true);
    expect(customer.content[0].text).toContain('No customer named "Bravo Customer"');
  });

  it("create_order writes into Alpha's company only", async () => {
    const res = await tool(alpha.token, "create_order", { customer: "Alpha Customer", items: [{ product: "Alpha Product", quantity: 2 }] });
    expect(res.isError).toBeFalsy();
    const rows = await asOwner((db) => db.query(`SELECT org_id FROM orders WHERE order_no = $1 AND org_id IN ($2, $3)`, [res.structuredContent.orderNo, alpha.org, bravo.org]));
    expect(rows.rows).toEqual([{ org_id: alpha.org }]);
    // Bravo ki duniya waisi hi
    const bravoOrders = await tool(bravo.token, "list_orders", {});
    expect(bravoOrders.structuredContent.orders.map((o: { orderNo: string }) => o.orderNo)).toEqual(["B-1"]);
  });
});

// ───── Database layer: connector role se seedha, Worker ke baghair ─────

/** Worker wala connection (HYPERDRIVE). App-layer mode mein yeh owner hai, aur RLS tests wahan maayne nahi rakhte. */
async function asConnector<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Company set kar ke ek transaction, jo hamesha ROLLBACK hoti hai (test kuch nahi badalta). */
async function asTenant<T>(org: string, fn: (db: Client) => Promise<T>): Promise<T> {
  return asConnector(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
      return await fn(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

const bypassesRls = await asConnector(async (db) => (await db.query(`SELECT rolbypassrls AS b FROM pg_roles WHERE rolname = current_user`)).rows[0].b as boolean);

describe.skipIf(bypassesRls)("data matrix: every table, as the connector role", () => {
  it.each(TABLES)("%s: with no company set, nothing is visible", async (t) => {
    const n = await asConnector((db) => db.query(`SELECT count(*)::int AS n FROM ${t}`));
    expect(n.rows[0].n).toBe(0);
  });

  it.each(TABLES)("%s: as Alpha, even a query with no WHERE sees only Alpha's row", async (t) => {
    const rows = await asTenant(alpha.org, (db) => db.query(`SELECT DISTINCT org_id FROM ${t}`));
    expect(rows.rows).toEqual([{ org_id: alpha.org }]);
  });

  it.each(TABLES)("%s: as Alpha, Bravo's rows can't be updated or deleted", async (t) => {
    await asTenant(alpha.org, async (db) => {
      expect((await db.query(`UPDATE ${t} SET org_id = org_id WHERE org_id = $1`, [bravo.org])).rowCount).toBe(0);
      expect((await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [bravo.org])).rowCount).toBe(0);
    });
  });

  it.each(TABLES)("%s: as Alpha, a row can't be moved into Bravo's company (WITH CHECK)", async (t) => {
    await expect(asTenant(alpha.org, (db) => db.query(`UPDATE ${t} SET org_id = $1`, [bravo.org]))).rejects.toThrow(/row-level security/);
  });

  it("as Alpha, a new row for Bravo is refused (WITH CHECK)", async () => {
    await expect(asTenant(alpha.org, (db) => db.query(`INSERT INTO categories (org_id, name) VALUES ($1, 'Sneaky')`, [bravo.org]))).rejects.toThrow(
      /row-level security/,
    );
  });

  it("every business table has RLS enabled AND forced", async () => {
    const res = await asOwner((db) =>
      db.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1) AND relkind = 'r' ORDER BY relname`, [TABLES]),
    );
    expect(res.rows).toHaveLength(TABLES.length);
    for (const r of res.rows) expect([r.relname, r.relrowsecurity, r.relforcerowsecurity]).toEqual([r.relname, true, true]);
  });
});

// ───── Lesson 19.10: woh raaste jahan RLS nahi lagta ─────

describe.skipIf(bypassesRls)("RLS gaps (lesson 19.10)", () => {
  it("the connector can't run any SECURITY DEFINER function, read a non-invoker view or a materialized view", async () => {
    const found = await asConnector((db) =>
      db.query(`
        SELECT 'function ' || p.oid::regprocedure AS what FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND has_function_privilege(p.oid, 'EXECUTE')
        UNION ALL
        SELECT 'view ' || c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'v' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false) AND has_table_privilege(c.oid, 'SELECT')
        UNION ALL
        SELECT 'materialized view ' || c.oid::regclass FROM pg_class c
         WHERE c.relkind = 'm' AND has_table_privilege(c.oid, 'SELECT')`),
    );
    expect(found.rows).toEqual([]);
  });

  it("neither role may TRUNCATE a business table (RLS doesn't apply to TRUNCATE)", async () => {
    const res = await asOwner((db) =>
      db.query(
        `SELECT t, has_table_privilege('stockroom_app', t, 'TRUNCATE') AS app, has_table_privilege('neondb_owner', t, 'TRUNCATE') AS owner
           FROM unnest($1::text[]) AS t`,
        [TABLES],
      ),
    );
    for (const r of res.rows) expect([r.t, r.app, r.owner]).toEqual([r.t, false, false]);
    await expect(asConnector((db) => db.query(`TRUNCATE order_items`))).rejects.toThrow(/permission denied/);
  });

  it("the connector role has no BYPASSRLS, isn't a superuser and can't create tables", async () => {
    const role = await asConnector((db) => db.query(`SELECT current_user AS who, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`));
    expect(role.rows[0]).toEqual({ who: "stockroom_app", rolbypassrls: false, rolsuper: false });
    await expect(asConnector((db) => db.query(`CREATE TABLE sneaky (id int)`))).rejects.toThrow(/permission denied/);
  });
});
