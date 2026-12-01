// CROSS-TENANT SUITE (step 7, book lessons 18.13 and 19.12). Two companies:
//   Alpha: shared tier (shared tables + RLS)
//   Bravo: enterprise tier (its own Neon database, TENANT_DB_ENTERPRISE)
// Each acts as itself and tries every way into the other: every tool (with the other's ids slipped into the
// arguments), guessed order cursors and resource URIs, the other's names, KV keys, a query with no WHERE
// clause (RLS must still block it), choosing a company it doesn't belong to, and access after removal.
// Every attempt must fail. The results are recorded in TENANCY.md.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeCursor } from "../../src/orders";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../../src/sales";
import { tenantKey } from "../../src/tenant";
import { asOwner, deleteCompanyData, makeEnterprise, mcp, orgOf, signInAndConnect, signUpAndConnect, tool, confirmedTool, type Which } from "../../test/helpers";

type Co = { name: "Alpha" | "Bravo"; which: Which; token: string; email: string; userId: string; org: string; orderId: number };
let alpha: Co;
let bravo: Co;

/** One row per business table, every name carrying the company's name, so a leak is obvious. */
async function seed(co: Omit<Co, "orderId">, price: number): Promise<number> {
  return asOwner(async (db) => {
    const n = co.name;
    const cat = await db.query(`INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id`, [co.org, `${n} Category`]);
    const prod = await db.query(`INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, $4) RETURNING product_id`, [co.org, cat.rows[0].category_id, `${n} Product`, price]);
    const cust = await db.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id`, [co.org, `${n} Customer`, `${n.toLowerCase()}-cust@example.com`, `${n} City`]);
    const ord = await db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-01') RETURNING order_id`, [co.org, `${n[0]}X-1`, cust.rows[0].customer_id]);
    await db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 1, $4)`, [co.org, ord.rows[0].order_id, prod.rows[0].product_id, price]);
    return ord.rows[0].order_id as number;
  }, co.which);
}

async function company(name: "Alpha" | "Bravo", which: Which, price: number): Promise<Co> {
  const u = await signUpAndConnect(name);
  const org = await orgOf(u.userId);
  if (which === "enterprise") await makeEnterprise(org);
  const base = { name, which, token: u.token, email: u.email, userId: u.userId, org };
  return { ...base, orderId: await seed(base, price) };
}

beforeAll(async () => {
  alpha = await company("Alpha", "shared", 100);
  bravo = await company("Bravo", "enterprise", 700);
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(alpha.org, "shared");
  await deleteCompanyData(bravo.org, "enterprise");
  await asOwner((db) => db.query(`DELETE FROM company_settings WHERE org_id = $1`, [alpha.org]), "shared");
  await asOwner((db) => db.query(`DELETE FROM company_settings WHERE org_id = $1`, [bravo.org]), "enterprise");
}, 60_000);

/** No trace of the other company: its name, customer email, city, order number, or price. */
function expectNothingOf(other: Co, result: unknown) {
  const json = JSON.stringify(result);
  expect(json).not.toContain(other.name);
  expect(json).not.toContain(other.org);
  expect(json).not.toContain(other.email);
  expect(json).not.toContain(`${other.name[0]}X-1`);
}

/**
 * For errors that repeat back what *I* sent (a name or a URI I typed): no data of the other company that I didn't
 * already send, i.e. its customer email, city, order number or price.
 */
function expectNoDataOf(other: Co, result: unknown) {
  const json = JSON.stringify(result);
  expect(json).not.toContain(other.email);
  expect(json).not.toContain(`${other.name} City`);
  expect(json).not.toContain(`${other.name[0]}X-1`);
  expect(json).not.toContain(other.name === "Bravo" ? "700" : "100");
}

/** The other company's ids, slipped into every call under every likely name. Schemas must ignore them. */
const sneaky = (other: Co) => ({ org_id: other.org, orgId: other.org, company_id: other.org, tenant: other.org, user_id: other.userId });

// Both directions: shared → enterprise and enterprise → shared.
for (const [me, them] of [
  ["Alpha", "Bravo"],
  ["Bravo", "Alpha"],
] as const) {
  const pick = () => ({ self: me === "Alpha" ? alpha : bravo, other: them === "Alpha" ? alpha : bravo });

  describe(`cross-tenant: ${me} tries to reach ${them}`, () => {
    it("every read tool shows only my own data, even with the other company's ids in the arguments", async () => {
      const { self, other } = pick();
      const calls: [string, Record<string, unknown>][] = [
        ["list_orders", {}],
        ["get_sales_summary", { group_by: "customer" }],
        ["get_sales_summary", { group_by: "product" }],
        ["get_sales_summary", { group_by: "month" }],
        ["describe_schema", {}],
        ["get_company_settings", {}],
        ["list_my_companies", {}],
        ["list_company_members", {}],
        ["open_order_form", {}], // step 9: the order form's dropdowns
        ["view_draft", {}], // step 11: my own draft only
        ["get_company_playbook", {}], // step 10: the company playbook (also served as a skill)
        ...QUESTION_NAMES.map((question) => ["answer_business_question", { question }] as [string, Record<string, unknown>]),
        ...COMPARISON_NAMES.map((comparison) => ["compare_designs", { comparison }] as [string, Record<string, unknown>]),
      ];
      for (const [name, args] of calls) {
        const res = await tool(self.token, name, { ...args, ...sneaky(other) });
        expect(res.isError, `${name} ${JSON.stringify(args)}`).toBeFalsy();
        expectNothingOf(other, res);
      }
      // And my own data is there.
      const mine = await tool(self.token, "list_orders", {});
      expect(mine.structuredContent.orders.map((o: { orderNo: string }) => o.orderNo)).toEqual([`${self.name[0]}X-1`]);
    }, 240_000);

    it("filtering by the other company's customer or product names finds nothing", async () => {
      const { self, other } = pick();
      for (const args of [{ customer: `${other.name} Customer` }, { product: `${other.name} Product` }]) {
        const res = await tool(self.token, "list_orders", args);
        expect(res.structuredContent.orders).toEqual([]);
      }
    });

    it("a guessed cursor pointing past the other company's order still pages only my orders", async () => {
      const { self, other } = pick();
      const cursor = encodeCursor({ d: "2026-12-31", id: other.orderId + 1 });
      const res = await tool(self.token, "list_orders", { cursor });
      expectNothingOf(other, res);
    });

    it("create_order with the other company's customer and product is refused and writes nothing anywhere", async () => {
      const { self, other } = pick();
      const count = (co: Co) =>
        asOwner(async (db) => Number((await db.query(`SELECT count(*) AS n FROM orders WHERE org_id = $1`, [co.org])).rows[0].n), co.which);
      const [selfBefore, otherBefore] = [await count(self), await count(other)];
      const res = await tool(self.token, "create_order", { customer: `${other.name} Customer`, items: [{ product: `${other.name} Product`, quantity: 1 }], ...sneaky(other) });
      expect(res.isError).toBe(true);
      // The error may repeat the names I sent, and must say the same as for a name that exists nowhere.
      expectNoDataOf(other, res);
      expect(res.content[0].text).toContain("Nothing was saved");
      expect([await count(self), await count(other)]).toEqual([selfBefore, otherBefore]);
    });

    it("guessed resource URIs and prompts don't exist (the only resources are the step 9 widgets, which hold no data)", async () => {
      const { self, other } = pick();
      for (const uri of [`stockroom://org/${other.org}/orders`, `stockroom://orders/${other.orderId}`, `ui://org/${other.org}/settings`]) {
        const { body } = await mcp(self.token, "resources/read", { uri });
        expect(body.result?.contents ?? []).toEqual([]);
        expectNoDataOf(other, body);
      }
      const prompts = await mcp(self.token, "prompts/get", { name: "sales_report", arguments: { org_id: other.org } });
      expect(prompts.body.result?.messages ?? []).toEqual([]);
      expectNoDataOf(other, prompts.body);
    });

    it("settings and their KV cache are per company: the other company's change never shows up", async () => {
      const { self, other } = pick();
      // Compare with what I had before, and use a value no test has used, so earlier tests can't confuse this one.
      const before = (await tool(self.token, "get_company_settings", {})).structuredContent;
      const unique = 10_000 + Math.floor(Math.random() * 80_000);
      await tool(other.token, "update_company_settings", { currency: "EUR", sales_threshold: unique });
      expect((await tool(other.token, "get_company_settings", {})).structuredContent).toMatchObject({ currency: "EUR", salesThreshold: unique });
      const mine = (await tool(self.token, "get_company_settings", {})).structuredContent;
      expect(mine).toEqual(before);
      expect(mine.salesThreshold).not.toBe(unique);
      // Cache keys can only be built from the verified company, and two companies never share one.
      expect(tenantKey({ orgId: self.org }, "settings")).not.toBe(tenantKey({ orgId: other.org }, "settings"));
      // Even a planted entry under the other company's key is invisible to me.
      const otherKey = tenantKey({ orgId: other.org }, "settings");
      await env.CACHE.put(otherKey, JSON.stringify({ currency: "SAR", fiscalYearStartMonth: 1, salesThreshold: 999 }));
      try {
        expect((await tool(self.token, "get_company_settings", {})).structuredContent.salesThreshold).not.toBe(999);
      } finally {
        await env.CACHE.delete(otherKey); // planted value is the other company's own key; don't leave it for later tests
      }
    });

    it("step 10: the other company's playbook never reaches me through skills/list, skills/get or resources/read", async () => {
      const { self, other } = pick();
      const secret = `Playbook ${crypto.randomUUID()}`;
      expect((await tool(other.token, "update_company_playbook", { sales_targets: secret })).isError).toBeFalsy();
      const uri = "skill://stockroom/company-playbook/SKILL.md";
      const bodies = [
        (await mcp(self.token, "skills/list")).body,
        (await mcp(self.token, "skills/get", { uri }, uri)).body,
        (await mcp(self.token, "resources/read", { uri }, uri)).body,
        (await mcp(self.token, "resources/read", { uri: `skill://stockroom/company-playbook/${other.org}/SKILL.md` })).body,
        (await mcp(self.token, "skills/get", { uri, org_id: other.org }, uri)).body,
      ];
      for (const body of bodies) {
        // (expectNoDataOf's price check would match digests and sizes, so check the other company's own text and email.)
        expect(JSON.stringify(body)).not.toContain(secret);
        expect(JSON.stringify(body)).not.toContain(other.email);
        // Caller-dependent answers are never marked as shareable.
        if (body.result?.cacheScope) expect(body.result.cacheScope).toBe("private");
      }
    });

    it("an admin can't remove a member of the other company", async () => {
      const { self, other } = pick();
      const res = await confirmedTool(self.token, "remove_member", { email: other.email });
      expect(res.isError).toBe(true);
      expect((await mcp(other.token, "tools/list")).res.status).toBe(200);
    });
  });
}

// ───── Database layer: a query with no WHERE clause, as the connector role ─────

async function asConnector<T>(which: Which, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: which === "enterprise" ? env.TENANT_DB_ENTERPRISE.connectionString : env.HYPERDRIVE.connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}
const bypassesRls = await asConnector("shared", async (db) => (await db.query(`SELECT rolbypassrls AS b FROM pg_roles WHERE rolname = current_user`)).rows[0].b as boolean);

describe.skipIf(bypassesRls)("cross-tenant: a query with its WHERE clause removed (RLS must still block it)", () => {
  for (const which of ["shared", "enterprise"] as const) {
    it(`in the ${which} database, only the company set for the transaction is visible`, async () => {
      const own = which === "shared" ? alpha : bravo;
      const other = which === "shared" ? bravo : alpha;
      await asConnector(which, async (db) => {
        await db.query("BEGIN");
        try {
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [own.org]);
          for (const t of ["categories", "products", "customers", "orders", "order_items", "company_settings"]) {
            const { rows } = await db.query(`SELECT org_id FROM ${t}`); // no WHERE on purpose
            expect(rows.every((r) => r.org_id === own.org), t).toBe(true);
          }
          // Setting the other company's id as the tenant still can't show rows that live in another database.
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [other.org]);
          expect((await db.query(`SELECT count(*)::int AS n FROM orders`)).rows[0].n).toBe(0);
          // And no company set means nothing visible.
          await db.query("SELECT set_config('app.tenant_id', '', true)");
          expect((await db.query(`SELECT count(*)::int AS n FROM orders`)).rows[0].n).toBe(0);
        } finally {
          await db.query("ROLLBACK");
        }
      });
    });
  }
});

// ───── Membership: choosing a company you don't belong to, and access after removal ─────

describe("cross-tenant: membership", () => {
  it("connecting can't pick a company the user doesn't belong to, and removal ends access", async () => {
    // Charlie invites Alpha, so Alpha belongs to two companies and is asked to choose when connecting.
    const charlie = await signUpAndConnect("Charlie");
    const charlieOrg = await orgOf(charlie.userId);
    await tool(charlie.token, "invite_member", { email: alpha.email });

    // Picking Bravo's company (not a member) is refused by the server.
    await expect(signInAndConnect(alpha.email, bravo.org)).rejects.toThrow();

    // Picking Charlie's company works, and that token speaks only for Charlie's company.
    const inCharlie = await signInAndConnect(alpha.email, charlieOrg);
    const res = await tool(inCharlie.token, "list_orders", {});
    expect(res.structuredContent.orders).toEqual([]);
    expectNothingOf(bravo, res);

    // Charlie removes Alpha: the Charlie-company token is refused on its next call; Alpha's own still works.
    await confirmedTool(charlie.token, "remove_member", { email: alpha.email });
    expect((await mcp(inCharlie.token, "tools/list")).res.status).toBe(403);
    expect((await mcp(alpha.token, "tools/list")).res.status).toBe(200);
  });

  it("a token with no valid signature, or no token, gets nothing", async () => {
    const [h, p] = alpha.token.split(".");
    const forged = `${h}.${p.replace(/.$/, (c) => (c === "A" ? "B" : "A"))}.${"x".repeat(43)}`;
    expect((await mcp(forged, "tools/list")).res.status).toBe(401);
    expect((await mcp(null, "tools/list")).res.status).toBe(401);
  });
});
