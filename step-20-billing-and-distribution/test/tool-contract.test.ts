import { beforeAll, describe, expect, it } from "vitest";
import { callConfirmedTool, callTool, currentUser, listTools, type ListedTool } from "./mcp-client";
import { seedCompany } from "./sales-db";

// What the host sees in tools/list is part of the contract: hosts decide
// whether to ask the user before a call from these annotations.
// - create_order adds rows and changes none (not destructive), and twice
//   makes two orders (not idempotent).
// - update_company_settings and invite_member overwrite or renew, so the same
//   call twice leaves the same result (idempotent), and take nothing away.
// - remove_member takes access away: the only destructive tool.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const expectedAnnotations: Record<string, ListedTool["annotations"]> = {
  list_orders: READ_ONLY,
  get_sales_summary: READ_ONLY,
  create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  describe_schema: READ_ONLY,
  answer_business_question: READ_ONLY,
  compare_designs: READ_ONLY,
  list_company_members: READ_ONLY,
  get_order: READ_ONLY,
  list_my_companies: READ_ONLY,
  get_company_settings: READ_ONLY,
  update_company_settings: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Step 8: search by meaning. Replacing a policy document deletes the old
  // version's rules, so add_policy_document is destructive (and idempotent).
  search_sales_policy: READ_ONLY,
  find_products: READ_ONLY,
  add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Step 9: opening the order form saves nothing; create_order does that.
  open_order_form: READ_ONLY,
  // Step 10: the playbook behind the company-playbook skill.
  get_company_playbook: READ_ONLY,
  update_company_playbook: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Step 11: the draft order in the user's UserState Durable Object.
  // add_to_draft sets quantities (idempotent); clear_draft throws the draft
  // away (destructive); submit_draft is idempotent through the draft's id.
  add_to_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  view_draft: READ_ONLY,
  clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Step 12: a bulk import adds orders (not destructive), and twice imports
  // the rows twice (not idempotent).
  bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  get_import_status: READ_ONLY,
  // Step 13: a report run. Starting twice makes two reports; approving twice
  // changes nothing more than once.
  start_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  get_report_status: READ_ONLY,
  approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Step 14: the same report as an MCP task.
  generate_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // Step 15: the Events fallback.
  list_recent_events: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  // Step 19: the intent-driven dashboard only reads.
  show_sales_dashboard: READ_ONLY,
  // Step 20: the plan (never counted), and an upgrade that records a Checkout
  // session and calls Stripe (open world) but changes no plan by itself.
  get_my_plan: READ_ONLY,
  upgrade_plan: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("tool contract", () => {
  it("lists exactly the twenty sales tools, the eight company tools and the three search tools, each with a title, description and output schema", async () => {
    const tools = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expectedAnnotations).sort());

    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length, tool.name).toBeGreaterThan(40);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("marks each tool read-only, idempotent or destructive as the table above says", async () => {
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
      await callTool("get_order", { order_no: "SO-0001" }),
      await callTool("list_my_companies", {}),
      await callTool("get_company_settings", {}),
      await callTool("update_company_settings", { salesThreshold: 250000 }),
      await callTool("invite_member", { email: "new.colleague@example.com" }),
      await callTool("open_order_form", { customer: "Karachi Foods" }),
      await callTool("update_company_playbook", { monthly_sales_target: 2500000, product_terms: [], sign_off_steps: [] }),
      await callTool("get_company_playbook", {}),
      await callTool("add_to_draft", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 2 }] }),
      await callTool("view_draft", {}),
      await callTool("submit_draft", {}),
      await callConfirmedTool("clear_draft", {}),
      await callTool("bulk_import_orders", { csv: "order_date,customer,product,quantity\n2026-01-02,Karachi Foods,Cooking Oil 1L,1" }),
      await callTool("get_import_status", {}),
      await callTool("start_sales_report", { year: 2025 }),
      await callTool("get_report_status", {}),
      await callTool("generate_sales_report", { year: 2025 }),
      await callTool("list_recent_events", {}),
      await callTool("get_my_plan", {}),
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
    const badCurrency = await callTool("update_company_settings", { currency: "rupees" });
    expect(badCurrency.isError).toBe(true);
    const nothingToChange = await callTool("update_company_settings", {});
    expect(nothingToChange.isError).toBe(true);
    const badEmail = await callTool("invite_member", { email: "not-an-email" });
    expect(badEmail.isError).toBe(true);
    const badOrderNo = await callTool("get_order", { order_no: "SO-1; drop table orders" });
    expect(badOrderNo.isError).toBe(true);
  });
});
