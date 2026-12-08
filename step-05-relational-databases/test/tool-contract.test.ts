import { beforeAll, describe, expect, it } from "vitest";
import { callTool, currentUser, listTools, type ListedTool } from "./mcp-client";
import { seedCompany } from "./sales-db";

// What the host sees in tools/list is part of the contract: hosts decide
// whether to ask the user before a call from these annotations. Every tool in
// step 5 only reads, so all four are readOnlyHint and none is destructive.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const expectedAnnotations: Record<string, ListedTool["annotations"]> = {
  describe_schema: READ_ONLY,
  answer_business_question: READ_ONLY,
  compare_designs: READ_ONLY,
  list_company_members: READ_ONLY,
};

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("tool contract", () => {
  it("lists exactly the three sales tools and list_company_members, each with a title, description and output schema", async () => {
    const tools = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expectedAnnotations).sort());

    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length, tool.name).toBeGreaterThan(40);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("marks every tool read-only and none destructive", async () => {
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
  });
});
