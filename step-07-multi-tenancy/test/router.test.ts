// Step 7 part 4: tenant router. Shared companies use the shared database, an enterprise company its own,
// and a misconfigured enterprise company fails instead of falling back to the shared tables.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectionStringFor, TenantRoutingError } from "../src/db";
import { asOwner, deleteCompanyData, makeEnterprise, orgOf, seedOneSale, signUpAndConnect, tool, type Which } from "./helpers";

const countOrders = (orgId: string, which: Which) =>
  asOwner(async (db) => Number((await db.query(`SELECT count(*) AS n FROM orders WHERE org_id = $1`, [orgId])).rows[0].n), which);

describe("step 07: connectionStringFor", () => {
  it("sends shared companies to HYPERDRIVE and an enterprise company to its own binding", () => {
    expect(connectionStringFor({ orgId: "a", tier: "shared", databaseBinding: null })).toBe(env.HYPERDRIVE.connectionString);
    const ent = connectionStringFor({ orgId: "b", tier: "enterprise", databaseBinding: "TENANT_DB_ENTERPRISE" });
    expect(ent).toBe(env.TENANT_DB_ENTERPRISE.connectionString);
    expect(ent).not.toBe(env.HYPERDRIVE.connectionString);
  });

  it("refuses an enterprise company with no binding, an unknown binding, or a non-tenant binding", () => {
    for (const databaseBinding of [null, "TENANT_DB_MISSING", "AUTH_DB", "HYPERDRIVE"]) {
      expect(() => connectionStringFor({ orgId: "b", tier: "enterprise", databaseBinding })).toThrow(TenantRoutingError);
    }
  });
});

describe("step 07: tenant router through the tools", () => {
  it("an enterprise company reads from its own database, and a shared company from the shared one", async () => {
    const ent = await signUpAndConnect("Ent");
    const shr = await signUpAndConnect("Shr");
    const [entOrg, shrOrg] = [await orgOf(ent.userId), await orgOf(shr.userId)];
    await makeEnterprise(entOrg);
    try {
      await seedOneSale(entOrg, "enterprise", "Enterprise Customer");
      await seedOneSale(shrOrg, "shared", "Shared Customer");

      const entRows = (await tool(ent.token, "answer_business_question", { question: "best_customers" })).structuredContent.rows;
      const shrRows = (await tool(shr.token, "answer_business_question", { question: "best_customers" })).structuredContent.rows;
      expect(entRows).toEqual([expect.objectContaining({ customer: "Enterprise Customer" })]);
      expect(shrRows).toEqual([expect.objectContaining({ customer: "Shared Customer" })]);

      // Each company's rows exist only in its own database.
      expect(await countOrders(entOrg, "shared")).toBe(0);
      expect(await countOrders(shrOrg, "enterprise")).toBe(0);
    } finally {
      await deleteCompanyData(entOrg, "enterprise");
      await deleteCompanyData(shrOrg, "shared");
    }
  });

  it("create_order for an enterprise company writes only to its own database", async () => {
    const ent = await signUpAndConnect("Ent");
    const entOrg = await orgOf(ent.userId);
    await makeEnterprise(entOrg);
    try {
      await seedOneSale(entOrg, "enterprise", "Enterprise Customer");
      const res = await tool(ent.token, "create_order", { customer: "Enterprise Customer", items: [{ product: "Test Product", quantity: 3 }] });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.total).toBe(1500);
      expect(await countOrders(entOrg, "enterprise")).toBe(2);
      expect(await countOrders(entOrg, "shared")).toBe(0);
    } finally {
      await deleteCompanyData(entOrg, "enterprise");
    }
  });

  it("a misconfigured enterprise company gets a clear error, never the shared database", async () => {
    const ent = await signUpAndConnect("Ent");
    const entOrg = await orgOf(ent.userId);
    await makeEnterprise(entOrg, "TENANT_DB_MISSING");
    try {
      // Rows in the shared database for this company must stay invisible to it.
      await seedOneSale(entOrg, "shared", "Should Not Be Seen");
      const res = await tool(ent.token, "answer_business_question", { question: "best_customers" });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res)).not.toContain("Should Not Be Seen");
      const order = await tool(ent.token, "create_order", { customer: "Should Not Be Seen", items: [{ product: "Test Product", quantity: 1 }] });
      expect(order.isError).toBe(true);
      expect(await countOrders(entOrg, "shared")).toBe(1);
    } finally {
      await deleteCompanyData(entOrg, "shared");
    }
  });
});
