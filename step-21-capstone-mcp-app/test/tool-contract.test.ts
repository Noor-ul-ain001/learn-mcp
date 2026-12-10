import { beforeAll, describe, expect, it } from "vitest";
import { callConfirmedTool, callTool, currentUser, listTools, type ListedTool } from "./mcp-client";
import { seedCompany } from "./inventory-db";

// What the host sees in tools/list is part of the contract: hosts decide
// whether to ask the user before a call from these annotations.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const ADDS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const SETS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const TAKES_AWAY = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const expectedAnnotations: Record<string, ListedTool["annotations"]> = {
  // Stock and the dashboard.
  list_products: READ_ONLY,
  get_product: READ_ONLY,
  show_inventory_dashboard: READ_ONLY,
  // A movement adds a row; twice adds two (not idempotent).
  record_stock_movement: ADDS,
  // The catalogue. A new supplier or product is a new row; a reorder rule is set.
  list_suppliers: READ_ONLY,
  add_supplier: ADDS,
  add_product: ADDS,
  set_reorder_rule: SETS,
  // Purchasing. The form saves nothing. Raising twice raises two orders
  // (unless the form's request id is the same). Approving commits money, so
  // decide_purchase_order is destructive and not idempotent (a second call
  // finds nothing to decide). Receiving twice adds nothing.
  open_reorder_form: READ_ONLY,
  create_purchase_order: ADDS,
  list_purchase_orders: READ_ONLY,
  get_purchase_order: READ_ONLY,
  decide_purchase_order: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  receive_delivery: SETS,
  cancel_purchase_order: TAKES_AWAY,
  // The draft in the user's Durable Object: lines are set (idempotent),
  // clearing throws it away, submitting is idempotent through the draft's id.
  add_to_po_draft: SETS,
  view_po_draft: READ_ONLY,
  clear_po_draft: TAKES_AWAY,
  submit_po_draft: SETS,
  // The company.
  list_my_companies: READ_ONLY,
  get_company_settings: READ_ONLY,
  update_company_settings: SETS,
  list_company_members: READ_ONLY,
  invite_member: SETS,
  remove_member: TAKES_AWAY,
  // Billing: the plan (never counted), and an upgrade that records a Checkout
  // session and calls Stripe (open world) but changes no plan by itself.
  get_my_plan: READ_ONLY,
  upgrade_plan: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("tool contract", () => {
  it("lists exactly the inventory, purchasing, company and billing tools, each with a title, description and output schema", async () => {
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
    const raised = await callTool<{ po_number: string }>("create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 12 }] });
    const results = [
      raised,
      await callTool("list_products", { limit: 100 }),
      await callTool("list_products", { status: "low" }),
      await callTool("get_product", { product: "Cooking Oil 1L" }),
      await callTool("show_inventory_dashboard", {}),
      await callTool("record_stock_movement", { product: "OIL-1L", kind: "sale", quantity: 3 }),
      await callTool("record_stock_movement", { product: "RICE-5KG", kind: "count", quantity: 50, note: "monthly count" }),
      await callTool("list_suppliers", {}),
      await callTool("add_supplier", { name: "Contract Test Supplies", lead_time_days: 2 }),
      await callTool("add_product", { sku: "TEST-1", name: "Contract Test Item", unit_cost: 10, reorder_point: 5, reorder_qty: 10, supplier: "Contract Test Supplies" }),
      await callTool("set_reorder_rule", { product: "TEST-1", reorder_point: 8 }),
      await callTool("open_reorder_form", {}),
      await callTool("list_purchase_orders", {}),
      await callTool("get_purchase_order", { po_number: raised.structuredContent!.po_number }),
      await callTool("receive_delivery", { po_number: "PO-0002" }),
      await callTool("add_to_po_draft", { supplier: "Sindh Rice Traders", lines: [{ product: "RICE-5KG", quantity: 20 }] }),
      await callTool("view_po_draft", {}),
      await callTool("submit_po_draft", {}),
      await callTool("add_to_po_draft", { lines: [{ product: "DAAL-1KG", quantity: 10 }] }),
      await callConfirmedTool("clear_po_draft", {}),
      await callTool("decide_purchase_order", { po_number: raised.structuredContent!.po_number, decision: "reject", reason: "contract test" }),
      await callTool("list_my_companies", {}),
      await callTool("get_company_settings", {}),
      await callTool("update_company_settings", { deliveryReminderDays: 3 }),
      await callTool("list_company_members", {}),
      await callTool("invite_member", { email: "new.colleague@example.com" }),
      await callTool("get_my_plan", {}),
    ];

    for (const result of results) {
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      expect(result.structuredContent).toBeDefined();
      expect(result.content[0]?.type).toBe("text");
      expect(result.content[0]?.text.length).toBeGreaterThan(0);
      expect(result.content[0]?.text.length).toBeLessThan(4000);
    }
  });

  it("rejects input outside the schema", async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ["list_products", { limit: 500 }],
      ["list_products", { status: "lowish" }],
      ["record_stock_movement", { product: "OIL-1L", kind: "receipt", quantity: 5 }],
      ["record_stock_movement", { product: "OIL-1L", kind: "count", quantity: -2 }],
      ["record_stock_movement", { product: "OIL-1L", kind: "sale", quantity: 1, price: 0 }],
      ["add_product", { sku: "bad sku!", name: "X", unit_cost: 1 }],
      ["set_reorder_rule", { product: "OIL-1L" }],
      ["create_purchase_order", { supplier: "Punjab Oil Mills", lines: [] }],
      ["create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 0 }] }],
      ["create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 1, unit_cost: 1 }] }],
      ["get_purchase_order", { po_number: "PO-1; drop table purchase_orders" }],
      ["decide_purchase_order", { po_number: "PO-0002", decision: "maybe" }],
      ["update_company_settings", { currency: "rupees" }],
      ["update_company_settings", {}],
      ["update_company_settings", { deliveryReminderDays: 60 }],
      ["invite_member", { email: "not-an-email" }],
    ];
    for (const [tool, args] of bad) expect((await callTool(tool, args)).isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
  });
});
