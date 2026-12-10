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
