import { expect } from "vitest";
import { callTool, type McpFetch, type ToolResult } from "./mcp-client";

// The tool half of the data matrix (book lesson 19.12): act as ONE company
// and call every tool, checking two things for each:
//
//   1. no leak: nothing of the other company's appears, and
//   2. it works: the company sees its OWN data (a tool whose query ran
//      outside forTenant() sees no rows at all, because with no company set
//      the policies match nothing, so this half catches that bug).
//
// Used twice: by data-matrix.test.ts with row-level security on, and by
// query-check.test.ts with it switched off, where only the tools' own
// "org_id = $1" filters stand between the companies.

/** What the other company has that this one doesn't. */
export const OTHER_COMPANY_MARKERS = ["Bob Secret", "Testabad", "bob.secret"];

/** The sample data every seeded company has (db/migrations 0001 to 0005). */
export const SEEDED = { categories: 7, products: 13, customers: 9, orders: 305, order_items: 608 };

const ANSWER_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "product_price_changes",
  "slow_products",
  "inactive_customers",
  "recent_orders",
] as const;

interface Call {
  tool: string;
  args: Record<string, unknown>;
  /** The tool's own data is there: the "it works" half. */
  ownData: (result: ToolResult<Record<string, unknown>>) => void;
}

const rowsOf = (r: ToolResult<Record<string, unknown>>) => r.structuredContent?.rows as unknown[] | undefined;

/**
 * Every read tool, with arguments that make it return as much as it can.
 * `otherCustomer` is a customer name only the OTHER company has: filtering
 * by it must find nothing.
 */
const readCalls = (otherCustomer: string): Call[] => [
  { tool: "list_orders", args: { limit: 50 }, ownData: (r) => expect((r.structuredContent!.orders as unknown[]).length).toBe(50) },
  { tool: "list_orders", args: { customer: otherCustomer }, ownData: (r) => expect(r.structuredContent!.orders).toEqual([]) },
  ...(["month", "product", "customer"] as const).map((group_by) => ({
    tool: "get_sales_summary",
    args: { group_by, limit: 36 },
    ownData: (r: ToolResult<Record<string, unknown>>) =>
      expect((r.structuredContent!.totals as { orders: number }).orders).toBeGreaterThanOrEqual(SEEDED.orders),
  })),
  ...ANSWER_QUESTIONS.map((question) => ({
    tool: "answer_business_question",
    args: { question, limit: 50 },
    ownData: (r: ToolResult<Record<string, unknown>>) => expect(rowsOf(r)!.length, question).toBeGreaterThan(0),
  })),
  // Step 19: the dashboard, every block at once (at most four per call, so two calls).
  {
    tool: "show_sales_dashboard",
    args: { blocks: ["kpis", "monthly_trend", "top_products", "top_customers"] },
    ownData: (r) => {
      const [kpis] = r.structuredContent!.blocks as Array<{ kind: string; kpis?: { orders: number; customers: number } }>;
      expect(kpis!.kpis!.orders).toBeGreaterThanOrEqual(SEEDED.orders);
      expect(kpis!.kpis!.customers).toBeGreaterThan(0);
    },
  },
  {
    tool: "show_sales_dashboard",
    args: { blocks: ["recent_orders"] },
    ownData: (r) => expect((r.structuredContent!.blocks as Array<{ orders: unknown[] }>)[0]!.orders.length).toBe(5),
  },
  // Step 15: the company's business events (the Events fallback tool).
  { tool: "list_recent_events", args: { limit: 50 }, ownData: (r) => expect(Array.isArray(r.structuredContent!.events)).toBe(true) },
  // Step 20: the company's own plan and usage, never another's.
  { tool: "get_my_plan", args: {}, ownData: (r) => expect((r.structuredContent!.usage as { limit: number }).limit).toBeGreaterThan(0) },
  {
    tool: "describe_schema",
    args: {},
    ownData: (r) => {
      const tables = r.structuredContent!.tables as Array<{ name: keyof typeof SEEDED; rowsInYourCompany: number }>;
      for (const t of tables) expect(t.rowsInYourCompany, t.name).toBeGreaterThanOrEqual(SEEDED[t.name]);
    },
  },
  // Step 8: search by meaning. The products are the company's own seeded
  // ones; the policy search may abstain (no policies loaded), but must answer.
  {
    tool: "find_products",
    args: { description: "detergent for washing clothes" },
    ownData: (r) => expect((r.structuredContent!.products as Array<{ name: string }>).map((p) => p.name)).toContain("Washing Powder 1kg"),
  },
  {
    tool: "search_sales_policy",
    args: { question: `What discount can I give ${otherCustomer}?` },
    ownData: (r) => expect(typeof r.structuredContent!.abstained).toBe("boolean"),
  },
  // Step 9: the order form's pick lists are the company's own customers and
  // products, and the model's guesses are matched to this company's names.
  // (A name only the other company has is tested in widgets.test.ts: it is
  // echoed back as "not found", so it can't go through the marker check here.)
  {
    tool: "open_order_form",
    args: { customer: "karachi foods", items: [{ product: "Cooking Oil", quantity: 2 }] },
    ownData: (r) => {
      expect((r.structuredContent!.customers as unknown[]).length).toBeGreaterThanOrEqual(SEEDED.customers);
      expect((r.structuredContent!.products as unknown[]).length).toBe(SEEDED.products);
      expect(r.structuredContent!.draft).toEqual({ customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 2 }] });
    },
  },
  ...(["customer_cities", "customer_emails", "product_prices", "revenue_total"] as const).map((comparison) => ({
    tool: "compare_designs",
    args: { comparison },
    ownData: (r: ToolResult<Record<string, unknown>>) => {
      const rows = rowsOf(r) as Array<Record<string, unknown>>;
      // The database side is this company's: never empty for a seeded one.
      const databaseSide = rows.map((row) => row.database_city ?? row.database_email ?? row.database_list_price ?? row.database);
      expect(databaseSide.some((v) => v !== null && v !== 0), comparison).toBe(true);
    },
  })),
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
 * The write half: create an order as `as` for one of its own customers, and
 * check it saved, with this company's price. Returns the new order number.
 */
export async function expectCreateOrderScoped(as: McpFetch): Promise<string> {
  const result = await callTool<{ order_no: string; customer: string; lines: Array<{ unit_price: number }> }>(
    "create_order",
    { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 2 }] },
    as,
  );
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  expect(result.structuredContent!.customer).toBe("Karachi Foods");
  // The seeded list price, not a price from another company's copy.
  expect(result.structuredContent!.lines[0]!.unit_price).toBe(560);
  const seen = await callTool<{ orders: Array<{ order_no: string }> }>("list_orders", { customer: "Karachi Foods", limit: 5 }, as);
  expect(seen.structuredContent!.orders.map((o) => o.order_no)).toContain(result.structuredContent!.order_no);
  return result.structuredContent!.order_no;
}
