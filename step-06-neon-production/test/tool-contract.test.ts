import { beforeAll, describe, expect, it } from "vitest";
import { callTool, currentUser, listTools, type ListedTool } from "./mcp-client";
import { seedCompany } from "./sales-db";

// What the host sees in tools/list is part of the contract: hosts decide
// whether to ask the user before a call from these annotations. create_order
// is the only tool that writes: it adds rows and changes none, so it is not
// destructive, and calling it twice makes two orders, so it isn't idempotent.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const expectedAnnotations: Record<string, ListedTool["annotations"]> = {
  list_orders: READ_ONLY,
  get_sales_summary: READ_ONLY,
  create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  describe_schema: READ_ONLY,
  answer_business_question: READ_ONLY,
  compare_designs: READ_ONLY,
  list_company_members: READ_ONLY,
};

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("tool contract", () => {
  it("lists exactly the six sales tools and list_company_members, each with a title, description and output schema", async () => {
    const tools = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expectedAnnotations).sort());

    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length, tool.name).toBeGreaterThan(40);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("marks every tool but create_order read-only, and none destructive", async () => {
    const tools = await listTools();
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toEqual(expectedAnnotations[tool.name]);
    }
  });

  it("takes no company or user ID as input", async () => {
    const tools = await listTools();
    for (const tool of tools) {
      const properties = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
      expect(properties.join(","), tool.name).not.toMatch(/org|company|user|tenant/i);
    }
  });

  it("returns structured content and a short text summary from every tool", async () => {
    const results = [
      await callTool("describe_schema", {}),
      await callTool("answer_business_question", { question: "monthly_revenue", year: 2026 }),
      await callTool("compare_designs", { comparison: "customer_cities" }),
      await callTool("list_company_members", {}),
      await callTool("list_orders", { limit: 50 }),
      await callTool("get_sales_summary", { group_by: "month", limit: 36 }),
      await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }),
    ];

    for (const result of results) {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toBeDefined();
      expect(result.content[0]?.type).toBe("text");
      expect(result.content[0]?.text.length).toBeGreaterThan(0);
      expect(result.content[0]?.text.length).toBeLessThan(4000);
    }
  });

  it("rejects input outside the schema", async () => {
    const badQuestion = await callTool("answer_business_question", { question: "drop table orders" });
    expect(badQuestion.isError).toBe(true);
    const badLimit = await callTool("answer_business_question", { question: "top_products", limit: 1000 });
    expect(badLimit.isError).toBe(true);
    const badTable = await callTool("describe_schema", { table: "staging.flat_sales" });
    expect(badTable.isError).toBe(true);
    const badPage = await callTool("list_orders", { limit: 500 });
    expect(badPage.isError).toBe(true);
    const badGroup = await callTool("get_sales_summary", { group_by: "region" });
    expect(badGroup.isError).toBe(true);
  });
});
