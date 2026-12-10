import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { signUpAndConnect, type SignedInUser } from "./auth-flow";
import { callTool, currentUser, withToken, type McpFetch } from "./mcp-client";
import { addPrivateOrder, seedCompany } from "./sales-db";

// Each company sees only its own sales, and admin tools check the role.
// "Alice" is the user test/setup.ts signed in; "Bob" signs up here, so he has
// his own personal company.

type Row = Record<string, string | number | boolean | null>;
interface Member {
  email: string;
  role: string;
}

const asUser = (user: SignedInUser): McpFetch => withToken(user.accessToken, (request) => exports.default.fetch(request));

const allRows = async (question: string, fetchMcp: McpFetch) =>
  (await callTool<{ rows: Row[] }>("answer_business_question", { question, limit: 50 }, fetchMcp)).structuredContent!.rows;

describe("sales data is private to each company", () => {
  it("never shows one company's customers, orders or totals to another", async () => {
    const aliceUser = currentUser();
    const bobUser = await signUpAndConnect("Bob");
    expect(bobUser.orgId).not.toBe(aliceUser.orgId);
    const alice = asUser(aliceUser);
    const bob = asUser(bobUser);

    await seedCompany(aliceUser.orgId);
    await seedCompany(bobUser.orgId);
    await addPrivateOrder(bobUser.orgId, "Bob Secret Traders");

    // Bob sees his extra customer and order...
    const bobCustomers = await allRows("best_customers", bob);
    expect(bobCustomers.map((r) => r.customer)).toContain("Bob Secret Traders");

    // ...Alice sees neither, in any question that lists customers or orders.
    for (const question of ["best_customers", "revenue_by_city", "recent_orders", "inactive_customers"]) {
      const text = JSON.stringify(await allRows(question, alice));
      expect(text, question).not.toContain("Bob Secret");
      expect(text, question).not.toContain("Testabad");
    }

    // The counts differ by exactly Bob's extra rows.
    const counts = async (fetchMcp: McpFetch) =>
      Object.fromEntries(
        (await callTool<{ tables: Array<{ name: string; rowsInYourCompany: number }> }>("describe_schema", {}, fetchMcp))
          .structuredContent!.tables.map((t) => [t.name, t.rowsInYourCompany]),
      );
    const aliceCounts = await counts(alice);
    const bobCounts = await counts(bob);
    expect(bobCounts.customers).toBe(aliceCounts.customers! + 1);
    expect(bobCounts.orders).toBe(aliceCounts.orders! + 1);
    expect(bobCounts.order_items).toBe(aliceCounts.order_items! + 1);
  });

  it("gives a company with no data empty answers, not another company's", async () => {
    const dana = asUser(await signUpAndConnect("Dana"));
    for (const question of ["monthly_revenue", "best_customers", "recent_orders"]) {
      expect(await allRows(question, dana), question).toEqual([]);
    }
    const compared = await callTool<{ rows: Row[] }>("compare_designs", { comparison: "customer_cities" }, dana);
    for (const row of compared.structuredContent!.rows) expect(row.database_city).toBeNull();
  });
});

describe("list_company_members is for admins only", () => {
  it("shows an admin the members of their own company only", async () => {
    const other = await signUpAndConnect("Someone Else");
    const result = await callTool<{ members: Member[] }>("list_company_members", {}, asUser(currentUser()));
    expect(result.isError).toBeFalsy();
    const emails = result.structuredContent!.members.map((m) => m.email);
    expect(emails).toEqual([currentUser().email]);
    expect(emails).not.toContain(other.email);
    expect(result.structuredContent!.members[0]?.role).toBe("admin");
  });

  it("refuses a member with a clear 403-style error", async () => {
    const carol = await signUpAndConnect("Carol");
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", carol.userId).run();

    const result = await callTool("list_company_members", {}, asUser(carol));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    expect(result.content[0]?.text).toContain("only an admin");
  });
});
