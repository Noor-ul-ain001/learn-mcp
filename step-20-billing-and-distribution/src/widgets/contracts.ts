import { z } from "zod";

// The contract between a tool and its widget: ONE Zod schema per result,
// used three ways:
//   - the tool's outputSchema (what tools/list tells the host and the model),
//   - the type the tool's handler must return, and
//   - the runtime check the widget runs on structuredContent before drawing
//     anything (widgets/shared/use-tool-result.ts).
//
// This file imports only Zod, so it can be bundled into the widgets as well
// as the Worker. Nothing here may import the database or cloudflare:workers.

/** The ui:// resources this server serves, one fixed screen each (book lesson 20.10). */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  // Step 14: progress, then the report, for generate_sales_report.
  taskStatus: "ui://stockroom/task-status.html",
  // Step 19: the intent-driven dashboard, composed of approved blocks.
  dashboard: "ui://stockroom/dashboard.html",
  // Step 20: the company's plan and this month's usage. No checkout inside it.
  myPlan: "ui://stockroom/my-plan.html",
} as const;

// ---------------------------------------------------------------------------
// list_orders → OrdersTable

export const orderSummarySchema = z.object({
  order_no: z.string(),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int(),
  units: z.number().int(),
  total: z.number().describe("Sum of quantity × unit price, in the company's own currency."),
});
export type OrderSummary = z.infer<typeof orderSummarySchema>;

export const orderListSchema = z.object({
  orders: z.array(orderSummarySchema).describe("Newest first."),
  nextCursor: z.string().nullable().describe("Pass as cursor to get the next page; null when this is the last page."),
});
export type OrderList = z.infer<typeof orderListSchema>;

// ---------------------------------------------------------------------------
// get_sales_summary → SalesChart

export const SALES_GROUPS = ["month", "product", "customer"] as const;
export type SalesGroup = (typeof SALES_GROUPS)[number];

export const salesGroupSchema = z.object({
  label: z.string().describe("The month (YYYY-MM), product name or customer name."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number(),
});

export const salesSummarySchema = z.object({
  group_by: z.enum(SALES_GROUPS),
  from: z.string().nullable(),
  to: z.string().nullable(),
  groups: z.array(salesGroupSchema).describe("Months oldest first; products and customers by revenue, highest first."),
  groups_in_range: z
    .number()
    .int()
    .describe("How many months, products or customers had sales in the range; more than groups.length when the list was cut by limit."),
  totals: z
    .object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() })
    .describe("Totals for the whole range, not only the groups shown."),
});
export type SalesSummary = z.infer<typeof salesSummarySchema>;

// ---------------------------------------------------------------------------
// create_order (called by the model, or by the OrderForm widget)

export const orderLineSchema = z.object({
  line_no: z.number().int(),
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.number().describe("Today's list price, copied onto the line so later price changes don't alter this order."),
  line_total: z.number(),
});

export const createdOrderSchema = z.object({
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.array(orderLineSchema),
  total: z.number(),
});
export type CreatedOrder = z.infer<typeof createdOrderSchema>;

// ---------------------------------------------------------------------------
// open_order_form → OrderForm

export const MAX_ORDER_LINES = 20;

export const draftLineSchema = z.object({ product: z.string(), quantity: z.number().int() });

export const orderFormSchema = z.object({
  currency: z.string().describe("ISO 4217 code of the company's prices, from its settings."),
  customers: z.array(z.object({ name: z.string(), city: z.string() })).describe("The company's customers, by name."),
  products: z
    .array(z.object({ name: z.string(), sku: z.string().nullable(), list_price: z.number() }))
    .describe("The company's products with today's list price."),
  draft: z
    .object({ customer: z.string().nullable(), items: z.array(draftLineSchema) })
    .describe("What the model pre-filled from the conversation, already matched to real names; the user can change it."),
  unmatched: z.array(z.string()).describe("Names the model suggested that match no customer or product of this company."),
});
export type OrderForm = z.infer<typeof orderFormSchema>;

// ---------------------------------------------------------------------------
// TaskStatus (step 14): what generate_sales_report returns, and the parts of
// get_report_status the widget reads while it polls. Loose: the full shapes
// are in src/reports/contracts.ts; the widget only needs these fields.

export const reportStartedSchema = z.object({ report_id: z.string(), year: z.number().int(), to_year: z.number().int() }).loose();

const rankedRow = z.object({ name: z.string(), revenue: z.number(), quantity: z.number() });
export const reportProgressSchema = z
  .object({
    report_id: z.string(),
    year: z.number().int(),
    to_year: z.number().int(),
    stage: z.string(),
    finished: z.boolean(),
    progress: z.string().nullable(),
    reason: z.string().nullable(),
    summary: z
      .object({
        orders: z.number(),
        revenue: z.number(),
        by_month: z.array(z.object({ month: z.string(), revenue: z.number(), orders: z.number() })),
        top_products: z.array(rankedRow),
        top_customers: z.array(rankedRow),
      })
      .loose()
      .nullable(),
  })
  .loose();
export type ReportProgress = z.infer<typeof reportProgressSchema>;

// ---------------------------------------------------------------------------
// show_sales_dashboard → Dashboard (step 19)
//
// Generative UI with guard rails: the model chooses WHICH blocks answer the
// user's intent, from this fixed list, and in what order. It never writes
// HTML, styles or queries. The server fills every block with live data for
// the caller's company, and the widget draws each block with one component
// from the widget library (widgets/lib/).

export const DASHBOARD_BLOCKS = ["kpis", "monthly_trend", "top_products", "top_customers", "recent_orders"] as const;
export type DashboardBlockKind = (typeof DASHBOARD_BLOCKS)[number];

/** What each block shows, for the tool's description and the widget's headings. */
export const DASHBOARD_BLOCK_MEANING: Record<DashboardBlockKind, string> = {
  kpis: "headline numbers: revenue, orders, units, customers and average order value",
  monthly_trend: "revenue for each month (up to the last 12 months in the range), as columns",
  top_products: "the five products with the most revenue, as bars",
  top_customers: "the five customers with the most revenue, as bars",
  recent_orders: "the five newest orders, as a table",
};

export const kpisSchema = z.object({
  revenue: z.number(),
  orders: z.number().int(),
  units: z.number().int(),
  customers: z.number().int().describe("Customers with at least one order in the range."),
  average_order: z.number().describe("Revenue divided by orders; 0 when there are no orders."),
});
export type Kpis = z.infer<typeof kpisSchema>;

export const dashboardBlockSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpis"), kpis: kpisSchema }),
  z.object({ kind: z.literal("monthly_trend"), groups: z.array(salesGroupSchema).describe("Oldest month first.") }),
  z.object({ kind: z.literal("top_products"), groups: z.array(salesGroupSchema) }),
  z.object({ kind: z.literal("top_customers"), groups: z.array(salesGroupSchema) }),
  z.object({ kind: z.literal("recent_orders"), orders: z.array(orderSummarySchema).describe("Newest first.") }),
]);
export type DashboardBlock = z.infer<typeof dashboardBlockSchema>;

export const dashboardSchema = z.object({
  title: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  blocks: z.array(dashboardBlockSchema).describe("In the order the model asked for them."),
});
export type Dashboard = z.infer<typeof dashboardSchema>;
// ---------------------------------------------------------------------------
// Step 20: get_my_plan -> the My plan widget.

const planSummarySchema = z.object({
  plan_id: z.enum(["free", "pro", "team"]),
  name: z.string(),
  price: z.string(),
  monthly_units: z.number().int(),
  features: z.array(z.string()),
});

export const myPlanSchema = z.object({
  plan: planSummarySchema.extend({ status: z.enum(["active", "past_due", "canceled"]) }),
  usage: z.object({
    period: z.string(),
    used: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    remaining: z.number().int().nonnegative(),
    resets_at: z.string(),
  }),
  /** The other plans, or [] when upgrades aren't offered in this listing. */
  plans: z.array(planSummarySchema),
  /** How the user can upgrade, in words. Never a checkout link: payment happens only on Stripe's page, opened by upgrade_plan. */
  upgrade_hint: z.string().nullable(),
});
export type MyPlan = z.infer<typeof myPlanSchema>;
