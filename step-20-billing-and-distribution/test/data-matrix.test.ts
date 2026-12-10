import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONNECTOR_ROLE } from "../src/db";
import { signUpAndConnect, type SignedInUser } from "./auth-flow";
import { callTool, currentUser, withToken, type McpFetch } from "./mcp-client";
import { asConnector, asSuperuser, attempt, BUSINESS_TABLES, ROUTING_TABLES, TENANT_TABLES, type BusinessTable } from "./pg";
import { addPrivateOrder, seedCompany } from "./sales-db";
import { expectCreateOrderScoped, expectEveryReadToolScoped } from "./tool-matrix";

// The data matrix (book lesson 19.12): act as ONE company (Alice's) against
// every business table and every tool, with another company (Bob's) in the
// same tables, and check each cell: can Alice read, insert, update or delete
// a row of Bob's? Does she still see her own? Then the configuration behind
// it: policies forced on every table, nothing that skips them.
//
// Row-level security is ON here, as in production. query-check.test.ts runs
// the tools again with it OFF; NOTES.md says which check catches which bug.

let alice: SignedInUser;
let bob: SignedInUser;
const as = (user: SignedInUser): McpFetch => withToken(user.accessToken, (request) => exports.default.fetch(request));

/** A valid row of Bob's for each table, so an insert fails only because of the policy. */
let bobRow: Record<BusinessTable, { sql: string; params: unknown[] }>;

beforeAll(async () => {
  alice = currentUser();
  bob = await signUpAndConnect("Bob");
  await seedCompany(alice.orgId);
  await seedCompany(bob.orgId);
  await addPrivateOrder(bob.orgId, "Bob Secret Traders");

  // Bob's IDs, read as the superuser (no policies), to build rows that would
  // pass every foreign key, so only the policy can refuse them.
  const ids = await asSuperuser(async (client) => {
    const one = async (sql: string) => (await client.query(sql, [bob.orgId])).rows[0] as Record<string, number>;
    return {
      ...(await one("select category_id from categories where org_id = $1 limit 1")),
      ...(await one("select product_id from products where org_id = $1 limit 1")),
      ...(await one("select customer_id from customers where org_id = $1 limit 1")),
      ...(await one("select order_id from orders where org_id = $1 limit 1")),
    };
  });
  bobRow = {
    categories: { sql: "insert into categories (org_id, name) values ($1, 'Matrix Category')", params: [bob.orgId] },
    products: {
      sql: "insert into products (org_id, category_id, name, list_price) values ($1, $2, 'Matrix Product', 1)",
      params: [bob.orgId, ids.category_id],
    },
    customers: {
      sql: "insert into customers (org_id, name, email, city) values ($1, 'Matrix Customer', 'matrix@example.test', 'Matrix')",
      params: [bob.orgId],
    },
    orders: {
      sql: "insert into orders (org_id, order_no, customer_id, order_date) values ($1, 'MATRIX-1', $2, current_date)",
      params: [bob.orgId, ids.customer_id],
    },
    order_items: {
      sql: "insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values ($1, $2, 999, $3, 1, 1)",
      params: [bob.orgId, ids.order_id, ids.product_id],
    },
  };
});

describe("data matrix: every table, as Alice's company, as the connector role", () => {
  it.each(BUSINESS_TABLES)("%s: Alice reads only her rows, and can't insert, update or delete Bob's", async (table) => {
    await asConnector(alice.orgId, async (client) => {
      const count = async (where: string) =>
        Number((await client.query(`select count(*) from ${table} where ${where}`, [bob.orgId])).rows[0].count);

      expect(await count("org_id <> $1 or org_id = $1"), "sees her own rows").toBeGreaterThan(0);
      expect(await count("org_id = $1"), "reads Bob's rows").toBe(0);

      const insert = await attempt(client, bobRow[table].sql, bobRow[table].params);
      expect(insert, "inserts a row for Bob").toEqual({ refused: "42501" }); // new row violates row-level security policy

      expect(await attempt(client, `update ${table} set org_id = org_id where org_id = $1`, [bob.orgId]), "updates Bob's rows").toEqual({ rows: 0 });
      expect(await attempt(client, `delete from ${table} where org_id = $1`, [bob.orgId]), "deletes Bob's rows").toEqual({ rows: 0 });
    });
  });

  it.each(BUSINESS_TABLES)("%s: with no company set, sees nothing and writes nothing", async (table) => {
    await asConnector(null, async (client) => {
      expect(Number((await client.query(`select count(*) from ${table}`)).rows[0].count)).toBe(0);
      expect(await attempt(client, bobRow[table].sql, bobRow[table].params)).toEqual({ refused: "42501" });
    });
  });

  it("Bob's rows are really there (so the zeros above mean something)", async () => {
    await asConnector(bob.orgId, async (client) => {
      for (const table of BUSINESS_TABLES) {
        expect(Number((await client.query(`select count(*) from ${table}`)).rows[0].count), table).toBeGreaterThan(0);
      }
    });
  });
});

describe("data matrix: every tool, as Alice", () => {
  it("every read tool shows Alice her own data and nothing of Bob's", async () => {
    await expectEveryReadToolScoped(as(alice));
  });

  it("create_order writes into Alice's company only", async () => {
    const bobBefore = await callTool<{ totals: { orders: number } }>("get_sales_summary", { group_by: "month" }, as(bob));
    const orderNo = await expectCreateOrderScoped(as(alice));

    const bobAfter = await callTool<{ totals: { orders: number } }>("get_sales_summary", { group_by: "month" }, as(bob));
    expect(bobAfter.structuredContent!.totals.orders).toBe(bobBefore.structuredContent!.totals.orders);
    // Bob has his own SO numbers, so look for the order by its date and customer instead.
    await asConnector(bob.orgId, async (client) => {
      const { rows } = await client.query("select count(*)::int as n from orders where org_id <> $1", [bob.orgId]);
      expect(rows[0].n, `Bob can see ${orderNo} of Alice's`).toBe(0);
    });
  });

  it("says 'not found' the same way for Bob's customer as for one that doesn't exist", async () => {
    const order = (customer: string) => callTool("create_order", { customer, items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, as(alice));
    const bobs = await order("Bob Secret Traders");
    const nobodys = await order("Nobody Such Traders");
    expect(bobs.isError).toBe(true);
    expect(nobodys.isError).toBe(true);
    expect(bobs.content[0]!.text.replace("Bob Secret Traders", "X")).toBe(nobodys.content[0]!.text.replace("Nobody Such Traders", "X"));
  });
});

describe("nothing goes around the policies", () => {
  it("forces row-level security on every table with an org_id column", async () => {
    await asSuperuser(async (client) => {
      // Every table with org_id, not only the known ones, so a new table
      // added without a policy fails here.
      const { rows } = await client.query<{ table: string; enabled: boolean; forced: boolean }>(`
        select c.relname as table, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')
          and c.relname <> all($1)
        order by 1`, [[...ROUTING_TABLES]]);
      expect(rows.map((r) => r.table).sort()).toEqual([...TENANT_TABLES].sort());
      for (const row of rows) expect(row, row.table).toMatchObject({ enabled: true, forced: true });
    });
  });

  it("has one policy per table, for every role, with the same USING and WITH CHECK", async () => {
    await asSuperuser(async (client) => {
      const { rows } = await client.query<{ tablename: string; roles: string; cmd: string; permissive: string; qual: string; with_check: string }>(
        "select tablename, roles::text, cmd, permissive, qual, with_check from pg_policies where schemaname = 'public' and tablename <> all($1) order by tablename",
        [[...ROUTING_TABLES]],
      );
      expect(rows.map((r) => r.tablename).sort()).toEqual([...TENANT_TABLES].sort());
      for (const p of rows) {
        expect(p.roles, p.tablename).toBe("{public}");
        expect(p.cmd, p.tablename).toBe("ALL");
        expect(p.permissive, p.tablename).toBe("PERMISSIVE");
        expect(p.qual, p.tablename).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
        expect(p.with_check, p.tablename).toBe(p.qual);
      }
    });
  });

  it("keeps billing_lookup narrow: the connector may only insert its own company's rows, and read them only through billing_company_for()", async () => {
    await asSuperuser(async (client) => {
      await client.query("insert into billing_lookup (kind, stripe_id, org_id) values ('checkout_session', 'cs_test_matrixalice', 'org-matrix-alice') on conflict do nothing");
    });
    // Alice's connector can't list, change or delete the index, or add a row for another company.
    await asConnector("org-matrix-alice", async (client) => {
      expect(await attempt(client, "select * from billing_lookup")).toEqual({ refused: "42501" });
      expect(await attempt(client, "update billing_lookup set org_id = 'x'")).toEqual({ refused: "42501" });
      expect(await attempt(client, "delete from billing_lookup")).toEqual({ refused: "42501" });
      expect(await attempt(client, "insert into billing_lookup values ('checkout_session', 'cs_test_matrixbob', 'org-matrix-bob')")).toEqual({ refused: "42501" });
      expect(await attempt(client, "insert into billing_lookup values ('checkout_session', 'cs_test_matrixown', 'org-matrix-alice')")).toEqual({ rows: 1 });
      // The one question it may ask: one exact id in, one company id out.
      const { rows } = await client.query("select billing_company_for('checkout_session', 'cs_test_matrixalice') as org");
      expect(rows[0].org).toBe("org-matrix-alice");
      const none = await client.query("select billing_company_for('checkout_session', 'cs_test_%') as org");
      expect(none.rows[0].org).toBeNull();
    });
    await asSuperuser(async (client) => {
      const { rows } = await client.query("select c.relrowsecurity as enabled, c.relforcerowsecurity as forced from pg_class c where c.relname = 'billing_lookup'");
      expect(rows[0]).toEqual({ enabled: true, forced: false });
      const policies = await client.query("select cmd from pg_policies where tablename = 'billing_lookup'");
      expect(policies.rows).toEqual([{ cmd: "INSERT" }]);
    });
  });

  it("gives no role TRUNCATE on a business table (row-level security doesn't apply to it)", async () => {
    await asSuperuser(async (client) => {
      const { rows } = await client.query<{ table: string; acl: string | null; truncaters: string[] }>(
        `select c.relname as table, c.relacl::text as acl,
                array(select a.grantee::regrole::text from aclexplode(c.relacl) a where a.privilege_type = 'TRUNCATE') as truncaters
         from pg_class c
         where c.relname = any($1::text[]) and c.relnamespace = 'public'::regnamespace`,
        [[...TENANT_TABLES]],
      );
      for (const row of rows) {
        // A NULL acl means "the defaults", which give the owner TRUNCATE.
        expect(row.acl, row.table).not.toBeNull();
        expect(row.truncaters, row.table).toEqual([]);
      }
    });
  });

  it("gives the connector role no SECURITY DEFINER function, no definer-rights view and no materialized view", async () => {
    await asSuperuser(async (client) => {
      const definers = await client.query(
        `select p.oid::regprocedure::text as fn
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema')
           and has_function_privilege($1, p.oid, 'execute')`,
        [CONNECTOR_ROLE],
      );
      // Step 20: exactly one, on purpose: the Stripe webhook's narrow lookup
      // (db/migrations/0018). Pinned below: one exact id in, one company id
      // out, a fixed search_path, so it can't be turned into a way around
      // the policies.
      expect(definers.rows, "SECURITY DEFINER functions run with their owner's rights and skip the policies").toEqual([{ fn: "billing_company_for(text,text)" }]);
      const pinned = await client.query(
        `select pg_get_function_result(p.oid) as returns, p.proconfig as config, l.lanname as language, p.provolatile as volatility
         from pg_proc p join pg_language l on l.oid = p.prolang where p.proname = 'billing_company_for'`,
      );
      expect(pinned.rows).toEqual([{ returns: "text", config: ["search_path=public, pg_temp"], language: "sql", volatility: "s" }]);
      // Only the connector role may call it (and the owner): not PUBLIC.
      const publicCall = await client.query("select has_function_privilege('public', 'billing_company_for(text,text)', 'execute') as ok");
      expect(publicCall.rows[0].ok).toBe(false);

      const views = await client.query(
        `select n.nspname || '.' || c.relname as view, c.relkind
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname not in ('pg_catalog', 'information_schema')
           and (c.relkind = 'm' or (c.relkind = 'v' and not coalesce(c.reloptions @> array['security_invoker=true'], false)))
           and has_table_privilege($1, c.oid, 'select')`,
        [CONNECTOR_ROLE],
      );
      expect(views.rows, "a view without security_invoker, or a materialized view, reads as its owner").toEqual([]);
    });
  });
});
