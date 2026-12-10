import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, ToolInputError, type TenantQuery } from "../db";
import { recordOrderEvents, requestDelivery } from "../events/outbox";
import { tenantFrom, type TenantContext } from "../tenant";
import { dateSchema, todayUtc } from "../sales/filters";
import { tableText } from "../sales/table-result";
import { logToolFailure, toolError } from "../tool-errors";
import { createdOrderSchema, MAX_ORDER_LINES } from "../widgets/contracts";

const MAX_LINES = MAX_ORDER_LINES;

const inputSchema = z.object({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("The exact name of an existing customer, as list_orders or answer_business_question shows it, for example \"Karachi Foods\". Case doesn't matter."),
  items: z
    .array(
      // Strict: an extra field such as unit_price is refused, not silently
      // dropped, so the model learns the price can't be set here.
      z.strictObject({
        product: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("The exact name of an existing product, for example \"Cooking Oil 1L\". Case doesn't matter."),
        quantity: z.number().int().min(1).max(10_000).describe("Units ordered, a whole number from 1 to 10000."),
      }),
    )
    .min(1)
    .max(MAX_LINES)
    .describe(`The order's lines, 1 to ${MAX_LINES}, each product once. The price is today's list price; it can't be set here.`),
  order_date: dateSchema
    .optional()
    .describe("The order date, YYYY-MM-DD, not in the future. Leave out for today."),
});

// Shared with the OrderForm widget, which calls create_order itself (src/widgets/contracts.ts).
const outputSchema = createdOrderSchema;
type Output = z.infer<typeof outputSchema>;

interface CustomerRow extends Record<string, unknown> {
  customer_id: number;
  name: string;
  city: string;
}
interface ProductRow extends Record<string, unknown> {
  product_id: number;
  name: string;
  list_price: number;
}

export interface OrderRequest {
  customer: string;
  items: Array<{ product: string; quantity: number }>;
  /** YYYY-MM-DD, already checked: not in the future, not before 2000. */
  date: string;
  /**
   * The draft this order comes from (step 11), stored on the order. A second
   * save with the same draft returns the order already made instead of a new one.
   */
  draftId?: string;
}

/**
 * Saves one order and its lines for the caller's company, inside the caller's
 * forTenant() write transaction. Used by create_order and by submit_draft
 * (step 11), so a draft is checked and priced exactly like a direct order.
 * Throws ToolInputError (rolled back, shown to the model) for an unknown
 * customer or product, or a product listed twice.
 */
export async function saveOrder(query: TenantQuery, caller: TenantContext, request: OrderRequest): Promise<Output & { alreadySaved: boolean }> {
  const { customer, items, date, draftId } = request;
  const wanted = items.map((item) => item.product.toLowerCase());
  const repeated = wanted.filter((name, i) => wanted.indexOf(name) !== i);
  if (repeated.length > 0) {
    throw new ToolInputError(`Each product may appear once; "${items[wanted.indexOf(repeated[0]!)]!.product}" is listed twice. Add the quantities together into one line.`);
  }

  if (draftId) {
    // Already saved from this draft (a retry after a dropped connection)?
    // Return that order, unchanged.
    const [existing] = await query<{ order_no: string }>("select order_no from orders where org_id = $1 and source_draft_id = $2", [caller.orgId, draftId]);
    if (existing) return { ...(await readSavedOrder(query, caller, existing.order_no)), alreadySaved: true };
  }

  // Both lookups are inside the caller's company. A customer or
  // product of another company is simply "not found", with the same
  // words as one that doesn't exist, so the error can't confirm that
  // another company has it.
  const [buyer] = await query<CustomerRow>(
    "select customer_id, name, city from customers where org_id = $1 and lower(name) = lower($2)",
    [caller.orgId, customer],
  );
  if (!buyer) {
    throw new ToolInputError(
      `No customer named "${customer}" in your company. Check the exact name with list_orders or answer_business_question (best_customers), then try again.`,
    );
  }

  const products = await query<ProductRow>(
    "select product_id, name, list_price::float8 as list_price from products where org_id = $1 and lower(name) = any($2::text[])",
    [caller.orgId, wanted],
  );
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const missing = items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => `"${item.product}"`);
  if (missing.length > 0) {
    const known = await query<{ name: string }>("select name from products where org_id = $1 order by name limit 30", [caller.orgId]);
    throw new ToolInputError(
      `No product named ${missing.join(", ")} in your company. Your products are: ${known.map((k) => k.name).join(", ") || "none yet"}.`,
    );
  }

  // The next order number. The advisory lock (released at COMMIT)
  // makes two create_order calls for the same company take turns
  // here, so they can't both read the same max and pick one number.
  await query("select pg_advisory_xact_lock(hashtextextended('create_order:' || $1, 0))", [caller.orgId]);
  const [next] = await query<{ order_no: string }>(
    `select 'SO-' || lpad((coalesce(max(substring(order_no from '^SO-([0-9]+)$')::int), 0) + 1)::text, 4, '0') as order_no
     from orders
     where org_id = $1 and order_no ~ '^SO-[0-9]+$'`,
    [caller.orgId],
  );

  const [order] = await query<{ order_id: number }>(
    "insert into orders (org_id, order_no, customer_id, order_date, source_draft_id) values ($1, $2, $3, $4, $5) returning order_id",
    [caller.orgId, next!.order_no, buyer.customer_id, date, draftId ?? null],
  );

  // All lines in one statement. unit_price is copied from today's
  // list_price, in SQL, so the model can't choose the price.
  const lines = items.map((item, i) => ({ line_no: i + 1, product: byName.get(item.product.toLowerCase())!, quantity: item.quantity }));
  await query(
    `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     select $1, $2, x.line_no, p.product_id, x.quantity, p.list_price
     from unnest($3::int[], $4::int[], $5::int[]) as x(line_no, product_id, quantity)
     join products p on p.org_id = $1 and p.product_id = x.product_id`,
    [caller.orgId, order!.order_id, lines.map((l) => l.line_no), lines.map((l) => l.product.product_id), lines.map((l) => l.quantity)],
  );

  const orderLines = lines.map((l) => ({
    line_no: l.line_no,
    product: l.product.name,
    quantity: l.quantity,
    unit_price: l.product.list_price,
    line_total: Math.round(l.quantity * l.product.list_price * 100) / 100,
  }));
  const total = Math.round(orderLines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;

  // Step 15: the order.created event (and sales.threshold_reached when this
  // order crosses the month's target) goes into the outbox in THIS
  // transaction, so it exists exactly when the order does.
  await recordOrderEvents(query, caller, { order_no: next!.order_no, order_date: date, total, customer: buyer.name });

  return {
    alreadySaved: false,
    order_no: next!.order_no,
    order_date: date,
    customer: buyer.name,
    city: buyer.city,
    lines: orderLines,
    total,
  };
}

/** An order as saveOrder returns it, read back from the database. */
async function readSavedOrder(query: TenantQuery, caller: TenantContext, orderNo: string): Promise<Output> {
  const lines = await query<{ order_date: string; customer: string; city: string; line_no: number; product: string; quantity: number; unit_price: number }>(
    `select to_char(o.order_date, 'YYYY-MM-DD') as order_date, cu.name as customer, cu.city, i.line_no, p.name as product, i.quantity, i.unit_price::float8 as unit_price
     from orders o
     join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
     join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
     join products p on p.org_id = i.org_id and p.product_id = i.product_id
     where o.org_id = $1 and o.order_no = $2
     order by i.line_no`,
    [caller.orgId, orderNo],
  );
  const orderLines = lines.map((l) => ({ line_no: l.line_no, product: l.product, quantity: l.quantity, unit_price: l.unit_price, line_total: Math.round(l.quantity * l.unit_price * 100) / 100 }));
  return {
    order_no: orderNo,
    order_date: lines[0]!.order_date,
    customer: lines[0]!.customer,
    city: lines[0]!.city,
    lines: orderLines,
    total: Math.round(orderLines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100,
  };
}

export function registerCreateOrder(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for the signed-in user's company: one existing customer and 1 to 20 lines of existing products with quantities. " +
        "Each line is charged the product's current list price. The order and all its lines are saved together or not at all, and it gets the next order number (SO-…). " +
        "Only call this when the user has asked to create the order and confirmed the customer, products and quantities; it is not undone by calling it again, it creates a second order. " +
        "If the user wants to fill the order in themselves, or hasn't said which customer, products or quantities, call open_order_form instead.",
      inputSchema,
      outputSchema,
      // It adds a row and changes nothing that exists: not destructive. Not
      // idempotent: calling it twice makes two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date }, ctx) => {
      const date = order_date ?? todayUtc();
      if (date > todayUtc()) return toolError(`The order date ${date} is in the future. Use today (${todayUtc()}) or an earlier date.`);
      if (date < "2000-01-01") return toolError("The order date must be 2000-01-01 or later.");

      let output: Output;
      try {
        const { alreadySaved: _new, ...saved } = await forTenant(ctx, (query, caller) => saveOrder(query, caller, { customer, items, date }), { write: true });
        output = saved;
      } catch (error) {
        // Nothing was saved: the transaction rolled back.
        if (error instanceof ToolInputError) return toolError(error.message);
        logToolFailure("create_order", error, ctx);
        return toolError("The order was not saved: the sales database could not be reached or refused it. Nothing was created. Try create_order again in a moment.");
      }

      // Committed: ask the events queue to deliver order.created (step 15).
      await requestDelivery(tenantFrom(ctx));

      const heading = `Created order ${output.order_no} for ${output.customer} (${output.city}) on ${output.order_date}, total ${output.total.toFixed(2)}.`;
      return {
        content: [{ type: "text", text: tableText(heading, ["line_no", "product", "quantity", "unit_price", "line_total"], output.lines) }],
        structuredContent: output,
      };
    },
  );
}
