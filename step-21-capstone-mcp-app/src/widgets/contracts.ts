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
  stockTable: "ui://inventory/stock-table.html",
  reorderForm: "ui://inventory/reorder-form.html",
  poCard: "ui://inventory/po-card.html",
  dashboard: "ui://inventory/dashboard.html",
  myPlan: "ui://inventory/my-plan.html",
} as const;

export const STOCK_STATUS = ["ok", "low", "out"] as const;
export const PO_STATUSES = ["pending_approval", "sent", "received", "rejected", "cancelled", "expired"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

/** Most lines one purchase order may have. */
export const MAX_PO_LINES = 30;

// ---------------------------------------------------------------------------
// list_products -> the stock table

export const stockRowSchema = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  on_hand: z.number().int().describe("Units in stock now: the sum of every stock movement."),
  reorder_point: z.number().int().describe("At or below this, the product needs reordering."),
  reorder_qty: z.number().int().describe("The usual quantity to order."),
  on_order: z.number().int().describe("Units on purchase orders waiting for approval or sent."),
  status: z.enum(STOCK_STATUS).describe("out: none left; low: at or below the reorder point; ok otherwise."),
  supplier: z.string().nullable(),
  unit_cost: z.number(),
});
export type StockRow = z.infer<typeof stockRowSchema>;

export const stockListSchema = z.object({
  currency: z.string(),
  products: z.array(stockRowSchema).describe("Lowest stock (relative to its reorder point) first."),
  low_stock_count: z.number().int().describe("How many products in the whole company are low or out, whatever the filters."),
  nextCursor: z.string().nullable().describe("Pass as cursor to get the next page; null when this is the last page."),
});
export type StockList = z.infer<typeof stockListSchema>;

// ---------------------------------------------------------------------------
// open_reorder_form -> the reorder form (it creates the PO with create_purchase_order)

export const reorderLineSchema = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  on_hand: z.number().int(),
  reorder_point: z.number().int(),
  on_order: z.number().int(),
  suggested_qty: z.number().int().describe("Enough to get back above the reorder point, at least the usual reorder quantity; 0 if nothing is needed."),
  unit_cost: z.number(),
});

export const reorderFormSchema = z.object({
  currency: z.string(),
  suppliers: z
    .array(z.object({ name: z.string(), lead_time_days: z.number().int(), lines: z.array(reorderLineSchema) }))
    .describe("Suppliers with at least one product to reorder, the most urgent first."),
  selected_supplier: z.string().nullable().describe("The supplier the form opens on."),
});
export type ReorderForm = z.infer<typeof reorderFormSchema>;

// ---------------------------------------------------------------------------
// get_purchase_order and create_purchase_order -> the purchase-order card

export const poLineSchema = z.object({
  line_no: z.number().int(),
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  unit_cost: z.number(),
  line_total: z.number(),
  received: z.number().int().nullable().describe("Units received against this line, or null before the delivery."),
});

export const poCardSchema = z.object({
  po_number: z.string(),
  status: z.enum(PO_STATUSES),
  supplier: z.object({ name: z.string(), email: z.string().nullable(), lead_time_days: z.number().int() }),
  lines: z.array(poLineSchema),
  total: z.number(),
  currency: z.string(),
  note: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  sent_at: z.string().nullable(),
  expected_on: z.string().nullable().describe("YYYY-MM-DD: when the supplier should deliver."),
  received_at: z.string().nullable(),
  reminders: z.number().int().describe("Delivery reminders recorded so far."),
  overdue: z.boolean().describe("Sent, and the expected date has passed without a delivery."),
  reason: z.string().nullable().describe("Why it was rejected, cancelled or expired, or the latest reminder."),
  next_step: z.string().describe("What happens next, in one sentence."),
  can_decide: z.boolean().describe("The caller is a manager and the order is waiting for approval."),
  can_receive: z.boolean().describe("The order is sent and can be received."),
});
export type PoCard = z.infer<typeof poCardSchema>;

// ---------------------------------------------------------------------------
// show_inventory_dashboard -> the dashboard

export const dashboardSchema = z.object({
  currency: z.string(),
  kpis: z.object({
    stock_value: z.number().describe("On-hand units times unit cost, across every product."),
    products: z.number().int(),
    low_stock: z.number().int(),
    out_of_stock: z.number().int(),
    open_pos: z.number().int().describe("Waiting for approval or sent."),
    overdue_pos: z.number().int(),
  }),
  low_stock: z.array(stockRowSchema).describe("The most urgent products to reorder, at most 8."),
  open_pos: z.array(
    z.object({ po_number: z.string(), supplier: z.string(), status: z.enum(PO_STATUSES), expected_on: z.string().nullable(), total: z.number(), overdue: z.boolean() }),
  ),
  movement_trend: z
    .array(z.object({ day: z.string().describe("YYYY-MM-DD"), units_in: z.number().int(), units_out: z.number().int() }))
    .describe("Units received and sold or written off per day, the last 14 days."),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

// ---------------------------------------------------------------------------
// get_my_plan -> the My plan widget (the self-serve billing extra, from step 20).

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
