import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { checkRange, containsPattern, dateRangeShape, decodeCursor, encodeCursor, type Cursor } from "../sales/filters";
import { tableText } from "../sales/table-result";
import { logToolFailure, toolError } from "../tool-errors";
import { orderListSchema, WIDGET_URIS } from "../widgets/contracts";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const inputSchema = z.object({
  ...dateRangeShape,
  customer: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Only orders from customers whose name contains this text (case doesn't matter), for example \"Karachi\"."),
  product: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Only orders with at least one line for a product whose name contains this text, for example \"Cooking Oil\"."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`Orders per page, newest first. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`),
  cursor: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("To get the next page, pass nextCursor from the previous list_orders result, with the same filters. Leave out for the first page."),
});

// The output schema is shared with the OrdersTable widget (src/widgets/contracts.ts).
const outputSchema = orderListSchema;
type Output = z.infer<typeof outputSchema>;

interface OrderRow extends Record<string, unknown> {
  order_id: number;
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

// Keyset pagination: each page starts after the last (order_date, order_id)
// of the previous one, so a page costs the same however deep it is, and an
// order created meanwhile can't shift rows between pages (OFFSET would).
//
// Every table is filtered by org_id = $1 even though row-level security
// would hide other companies' rows anyway: the policy is the safety net, not
// the filter (NOTES.md, "Which check catches which bug").
const SQL = `
  select o.order_id,
         o.order_no,
         to_char(o.order_date, 'YYYY-MM-DD') as order_date,
         cu.name as customer,
         cu.city,
         count(i.line_no)::int as lines,
         sum(i.quantity)::int as units,
         sum(i.quantity * i.unit_price)::float8 as total
  from orders o
  join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
  join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
  where o.org_id = $1
    and ($2::date is null or o.order_date >= $2::date)
    and ($3::date is null or o.order_date <= $3::date)
    and ($4::text is null or cu.name ilike $4::text)
    and ($5::text is null or exists (
          select 1
          from order_items pi
          join products p on p.org_id = pi.org_id and p.product_id = pi.product_id
          where pi.org_id = $1 and pi.order_id = o.order_id and p.name ilike $5::text))
    and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::int))
  group by o.order_id, o.order_no, o.order_date, cu.name, cu.city
  order by o.order_date desc, o.order_id desc
  limit $8`;

export function registerListOrders(server: McpServer): void {
  // registerAppTool is the standard MCP Apps helper: the same registerTool,
  // plus _meta.ui.resourceUri (and the older "ui/resourceUri" key) so a host
  // that renders MCP Apps shows the OrdersTable widget with the result.
  // A host that doesn't simply shows the text below.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in user's company's orders, newest first, one page at a time, with each order's date, customer, city, number of lines, units and total, " +
        "and show them as an interactive orders table the user can page through. Use it when the user wants to see, browse or check individual orders (\"show me last month's orders\", \"orders from Karachi Foods\"). " +
        "Filter by date range, customer name or product name. When nextCursor is not null there are more orders: call list_orders again with cursor set to it and the same filters. " +
        "For totals by month, product or customer use get_sales_summary instead of paging through every order.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
    },
    async ({ from, to, customer, product, limit, cursor }, ctx) => {
      const rangeError = checkRange(from, to);
      if (rangeError) return toolError(rangeError);

      let after: Cursor | null = null;
      if (cursor !== undefined) {
        after = decodeCursor(cursor);
        if (!after) return toolError("That cursor isn't one list_orders made. Call list_orders again without a cursor to start from the first page.");
      }

      const pageSize = limit ?? DEFAULT_LIMIT;
      let rows: OrderRow[];
      try {
        rows = await forTenant(ctx, (query, caller) =>
          query<OrderRow>(SQL, [
            caller.orgId,
            from ?? null,
            to ?? null,
            containsPattern(customer),
            containsPattern(product),
            after?.d ?? null,
            after?.i ?? null,
            // One more than a page, to know whether another page exists.
            pageSize + 1,
          ]),
        );
      } catch (error) {
        logToolFailure("list_orders", error, ctx);
        return toolError("The sales database could not be reached just now. Try list_orders again in a moment.");
      }

      const page = rows.slice(0, pageSize);
      const last = page.at(-1);
      const nextCursor = rows.length > pageSize && last ? encodeCursor({ d: last.order_date, i: last.order_id }) : null;

      const output: Output = {
        // order_id is the database's internal key; people know orders by order_no.
        orders: page.map(({ order_id: _internal, ...order }) => order),
        nextCursor,
      };
      const columns = ["order_no", "order_date", "customer", "city", "lines", "units", "total"];
      const heading = `${page.length} order(s)${after ? " on this page" : ""}, newest first.`;
      const more = nextCursor
        ? `\nMore orders: call list_orders again with cursor "${nextCursor}" and the same filters.`
        : "\nThis is the last page.";
      return {
        content: [{ type: "text", text: tableText(heading, columns, output.orders) + more }],
        structuredContent: output,
      };
    },
  );
}
