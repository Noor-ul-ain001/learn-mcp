import { describe, expect, it } from "vitest";
import { CONNECTOR_ROLE } from "../src/db";
import { callTool } from "./mcp-client";
import { asConnector, asSuperuser, attempt } from "./pg";

// The connector role is the Worker's only way into the business data, so its
// limits are tested directly against the database the migrations built.

interface RoleRow {
  rolbypassrls: boolean;
  rolsuper: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolcanlogin: boolean;
}

/** Runs one statement as the connector role (with a company set), always rolled back. */
async function asConnectorRole(sql: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await asConnector("org_role_test", (client) => attempt(client, sql));
  return "refused" in result ? { ok: false, error: result.refused } : { ok: true };
}

describe("the connector role", () => {
  it("has no BYPASSRLS and no admin rights", async () => {
    const { rows } = await asSuperuser((client) =>
      client.query<RoleRow>("select rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin from pg_roles where rolname = $1", [
        CONNECTOR_ROLE,
      ]),
    );

    expect(rows).toHaveLength(1);
    // If this is true, every row-level security policy is skipped for the Worker.
    expect(rows[0]!.rolbypassrls).toBe(false);
    expect(rows[0]).toMatchObject({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: true });
  });

  it("can read and write business rows", async () => {
    for (const sql of [
      "select count(*) from orders",
      "select count(*) from order_items",
      "update customers set city = city where false",
      "delete from order_items where false",
      "select count(*) from staging.flat_sales",
    ]) {
      expect(await asConnectorRole(sql), sql).toEqual({ ok: true });
    }
  });

  it.each([
    ["create a table", "create table sneaky (id int)"],
    ["alter a table", "alter table orders add column note text"],
    ["drop a table", "drop table order_items"],
    ["truncate a table", "truncate order_items"],
    ["read the migration log", "select * from public.schema_migrations"],
    ["write the spreadsheet", "delete from staging.flat_sales"],
  ])("can't %s", async (_what, sql) => {
    const result = await asConnectorRole(sql);
    expect(result.ok, sql).toBe(false);
  });

  it("has every grant the tools need", async () => {
    // Every tool query runs as the connector (src/db.ts sets the role), so a
    // missing grant would make this call fail.
    const result = await callTool("compare_designs", { comparison: "revenue_total" });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
  });
});
