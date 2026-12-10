import { expect } from "vitest";
import { callTool, type McpFetch, type ToolResult } from "./mcp-client";

// The tool half of the data matrix (book lesson 19.12): act as ONE company
// and call every read tool, checking two things for each:
//
//   1. no leak: nothing of the other company's appears, and
//   2. it works: the company sees its OWN data (a tool whose query ran
//      outside forTenant() sees no rows at all, because with no company set
//      the policies match nothing, so this half catches that bug).

/** What the other company has that this one doesn't (test/inventory-db.ts addPrivateProduct). */
export const OTHER_COMPANY_MARKERS = ["Bob Secret"];

/** The sample data every seeded company has (db/migrations/0003). */
export const SEEDED = { suppliers: 5, products: 16, purchase_orders: 2 };

interface Call {
  tool: string;
  args: Record<string, unknown>;
  ownData: (result: ToolResult<Record<string, unknown>>) => void;
}

const sc = (r: ToolResult<Record<string, unknown>>) => r.structuredContent!;

const readCalls = (otherName: string): Call[] => [
  { tool: "list_products", args: { limit: 100 }, ownData: (r) => expect((sc(r).products as unknown[]).length).toBeGreaterThanOrEqual(SEEDED.products) },
  { tool: "list_products", args: { status: "low", limit: 100 }, ownData: (r) => expect((sc(r).products as unknown[]).length).toBeGreaterThan(0) },
  { tool: "list_products", args: { search: otherName }, ownData: (r) => expect(sc(r).products).toEqual([]) },
  { tool: "list_products", args: { supplier: otherName }, ownData: (r) => expect(sc(r).products).toEqual([]) },
  { tool: "get_product", args: { product: "OIL-1L" }, ownData: (r) => expect((sc(r).movements as unknown[]).length).toBeGreaterThan(0) },
  { tool: "list_suppliers", args: {}, ownData: (r) => expect((sc(r).suppliers as unknown[]).length).toBeGreaterThanOrEqual(SEEDED.suppliers) },
  { tool: "list_suppliers", args: { search: otherName }, ownData: (r) => expect(sc(r).suppliers).toEqual([]) },
  { tool: "list_purchase_orders", args: { status: "all", limit: 100 }, ownData: (r) => expect((sc(r).purchase_orders as unknown[]).length).toBeGreaterThanOrEqual(SEEDED.purchase_orders) },
  { tool: "get_purchase_order", args: { po_number: "PO-0002" }, ownData: (r) => expect(sc(r).status).toBe("sent") },
  {
    tool: "show_inventory_dashboard",
    args: {},
    ownData: (r) => {
      const k = sc(r).kpis as { products: number; stock_value: number };
      expect(k.products).toBeGreaterThanOrEqual(SEEDED.products);
      expect(k.stock_value).toBeGreaterThan(0);
      expect((sc(r).movement_trend as unknown[]).length).toBe(14);
    },
  },
  { tool: "open_reorder_form", args: {}, ownData: (r) => expect((sc(r).suppliers as unknown[]).length).toBeGreaterThan(0) },
  { tool: "view_po_draft", args: {}, ownData: (r) => expect("draft" in sc(r)).toBe(true) },
  { tool: "get_company_settings", args: {}, ownData: (r) => expect(JSON.stringify(sc(r))).toContain("currency") },
  { tool: "get_my_plan", args: {}, ownData: (r) => expect((sc(r).usage as { limit: number }).limit).toBeGreaterThan(0) },
];

/**
 * Calls every read tool as `as` and checks both halves of the matrix for
 * each. `markers` is text only the OTHER company has.
 */
export async function expectEveryReadToolScoped(as: McpFetch, markers: string[] = OTHER_COMPANY_MARKERS): Promise<void> {
  for (const call of readCalls(markers[0]!)) {
    const label = `${call.tool} ${JSON.stringify(call.args)}`;
    const result = await callTool<Record<string, unknown>>(call.tool, call.args, as);
    expect(result.isError, `${label}: ${result.content[0]?.text}`).toBeFalsy();
    const everything = JSON.stringify(result);
    for (const marker of markers) expect(everything, `${label} leaked "${marker}"`).not.toContain(marker);
    call.ownData(result);
  }
}

/**
 * The write half: raise a purchase order as `as` to one of its own
 * suppliers, and check it saved, priced at this company's cost. Returns the
 * new order's number.
 */
export async function expectCreatePurchaseOrderScoped(as: McpFetch): Promise<string> {
  const result = await callTool<{ po_number: string; status: string; supplier: { name: string }; lines: Array<{ unit_cost: number }> }>(
    "create_purchase_order",
    { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 12 }] },
    as,
  );
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  expect(result.structuredContent!.supplier.name).toBe("Punjab Oil Mills");
  expect(result.structuredContent!.status).toBe("pending_approval");
  // The seeded unit cost, never a cost from another company's copy.
  expect(result.structuredContent!.lines[0]!.unit_cost).toBe(560);
  const seen = await callTool<{ purchase_orders: Array<{ po_number: string }> }>("list_purchase_orders", {}, as);
  expect(seen.structuredContent!.purchase_orders.map((o) => o.po_number)).toContain(result.structuredContent!.po_number);
  return result.structuredContent!.po_number;
}
