import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { tableText } from "../sales/table-result";
import { logToolFailure, toolError } from "../tool-errors";

// One order by its number. Order numbers are per company (every company has
// an SO-0001), so a number never identifies another company's order: the
// lookup runs inside the caller's company, and a number that exists only in
// another company gets exactly the same "not found" as one that exists
// nowhere, so the reply can't confirm another company's order exists.

const inputSchema = z.object({
  order_no: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,40}$/, "An order number is letters, digits and dashes, such as SO-0042.")
    .describe("The order number as list_orders shows it, for example \"SO-0042\"."),
});

const lineSchema = z.object({
  line_no: z.number().int(),
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.number(),
  line_total: z.number(),
});
const outputSchema = z.object({
  order_no: z.string(),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  city: z.string(),
  lines: z.array(lineSchema),
  total: z.number().describe("In the company's own currency (get_company_settings)."),
});
type Output = z.infer<typeof outputSchema>;

interface LineRow extends Record<string, unknown> {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  line_no: number;
  product: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

const SQL = `
  select o.order_no,
         to_char(o.order_date, 'YYYY-MM-DD') as order_date,
         cu.name as customer,
         cu.city,
         i.line_no,
         p.name as product,
         i.quantity,
         i.unit_price::float8 as unit_price,
         (i.quantity * i.unit_price)::float8 as line_total
  from orders o
  join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
  join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
  join products p on p.org_id = i.org_id and p.product_id = i.product_id
  where o.org_id = $1 and upper(o.order_no) = upper($2)
  order by i.line_no`;

export function registerGetOrder(server: McpServer): void {
  server.registerTool(
    "get_order",
    {
      title: "Get an order",
      description:
        "Show one of the signed-in user's company's orders by its order number (such as SO-0042): date, customer, city and every line with product, quantity, price and total. " +
        "Use list_orders first to find an order number. Only the user's own company's orders can be found.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ order_no }, ctx) => {
      let rows: LineRow[];
      try {
        rows = await forTenant(ctx, (query, caller) => query<LineRow>(SQL, [caller.orgId, order_no]));
      } catch (error) {
        logToolFailure("get_order", error, ctx);
        return toolError("The sales database could not be reached just now. Try get_order again in a moment.");
      }
      const first = rows[0];
      if (!first) {
        return toolError(`There is no order ${order_no} in your company. Call list_orders to see your company's order numbers.`);
      }
      const output: Output = {
        order_no: first.order_no,
        order_date: first.order_date,
        customer: first.customer,
        city: first.city,
        lines: rows.map(({ line_no, product, quantity, unit_price, line_total }) => ({ line_no, product, quantity, unit_price, line_total })),
        total: Math.round(rows.reduce((sum, r) => sum + r.line_total, 0) * 100) / 100,
      };
      const heading = `Order ${output.order_no} for ${output.customer} (${output.city}) on ${output.order_date}, total ${output.total.toFixed(2)}.`;
      return {
        content: [{ type: "text", text: tableText(heading, ["line_no", "product", "quantity", "unit_price", "line_total"], output.lines) }],
        structuredContent: output,
      };
    },
  );
}
