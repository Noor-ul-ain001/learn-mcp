import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { checkRange, dateRangeShape } from "../sales/filters";
import { LINES } from "../sales/questions";
import { tableText } from "../sales/table-result";
import { logToolFailure, toolError } from "../tool-errors";
import { SALES_GROUPS, salesGroupSchema, salesSummarySchema, WIDGET_URIS, type SalesGroup } from "../widgets/contracts";

const GROUPS = SALES_GROUPS;
type Group = SalesGroup;
const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 36;

const inputSchema = z.object({
  group_by: z
    .enum(GROUPS)
    .describe("month: totals for each month; product: the top products by revenue; customer: the top customers by revenue."),
  ...dateRangeShape,
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`How many groups: the most recent months, or the top products or customers. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`),
});

// The output schema is shared with the SalesChart widget (src/widgets/contracts.ts).
const groupSchema = salesGroupSchema;
const outputSchema = salesSummarySchema;
type Output = z.infer<typeof outputSchema>;

// The label each grouping reports, the join it needs, and its order. Fixed
// SQL fragments chosen by the enum, so no input text ever becomes SQL.
const GROUPING: Record<Group, { label: string; join: string; order: string }> = {
  month: { label: "to_char(date_trunc('month', o.order_date), 'YYYY-MM')", join: "", order: "label desc" },
  product: {
    label: "p.name",
    join: "join products p on p.org_id = i.org_id and p.product_id = i.product_id",
    order: "revenue desc, label",
  },
  customer: {
    label: "cu.name",
    join: "join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id",
    order: "revenue desc, label",
  },
};

// The same order lines and the same date filter for both queries, so the
// totals always match the groups. $1 is the company, $2 and $3 the range.
const RANGE = "i.org_id = $1 and ($2::date is null or o.order_date >= $2::date) and ($3::date is null or o.order_date <= $3::date)";

type GroupRow = z.infer<typeof groupSchema>;
interface TotalRow extends Record<string, unknown> {
  orders: number;
  units: number;
  revenue: number;
  groups: number;
}

export function registerGetSalesSummary(server: McpServer): void {
  // Linked to the SalesChart widget (see list-orders.ts for registerAppTool).
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarise sales",
      description:
        "Total the signed-in user's company's sales (orders, units and revenue) grouped by month, product or customer, optionally within a date range, " +
        "plus the totals for the whole range, and show them as an interactive sales chart (columns by month, bars for products or customers). " +
        "Use this for trends, rankings, comparisons and \"how much did we sell\" questions, or when the user asks for a chart or graph. " +
        "For a full monthly review (several calls, the target, a written summary), follow the monthly-sales-review skill if it is loaded. " +
        "To see the individual orders use list_orders; for the ten fixed business questions (price changes, inactive customers…) use answer_business_question.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    async ({ group_by, from, to, limit }, ctx) => {
      const rangeError = checkRange(from, to);
      if (rangeError) return toolError(rangeError);
      const g = GROUPING[group_by];

      let groups: GroupRow[], totals: TotalRow;
      try {
        [groups, totals] = await forTenant(ctx, async (query, caller) => {
          const range = [caller.orgId, from ?? null, to ?? null];
          const rows = await query<GroupRow>(
            `select ${g.label} as label,
                    count(distinct o.order_id)::int as orders,
                    sum(i.quantity)::int as units,
                    sum(i.quantity * i.unit_price)::float8 as revenue
             from ${LINES}
             ${g.join}
             where ${RANGE}
             group by 1
             order by ${g.order}
             limit $4`,
            [...range, limit ?? DEFAULT_LIMIT],
          );
          const [total] = await query<TotalRow>(
            `select count(distinct o.order_id)::int as orders,
                    coalesce(sum(i.quantity), 0)::int as units,
                    coalesce(sum(i.quantity * i.unit_price), 0)::float8 as revenue,
                    count(distinct ${group_by === "month" ? "date_trunc('month', o.order_date)" : group_by === "product" ? "i.product_id" : "o.customer_id"})::int as groups
             from ${LINES}
             where ${RANGE}`,
            range,
          );
          return [rows, total!] as const;
        });
      } catch (error) {
        logToolFailure("get_sales_summary", error, ctx);
        return toolError("The sales database could not be reached just now. Try get_sales_summary again in a moment.");
      }

      // Months were fetched newest first, so "limit" keeps the most recent;
      // they read better oldest first.
      if (group_by === "month") groups.reverse();

      const output: Output = {
        group_by,
        from: from ?? null,
        to: to ?? null,
        groups,
        groups_in_range: totals.groups,
        totals: { orders: totals.orders, units: totals.units, revenue: totals.revenue },
      };
      const range = from || to ? ` from ${from ?? "the start"} to ${to ?? "today"}` : "";
      const shown = groups.length < totals.groups ? ` (showing ${groups.length} of ${totals.groups})` : "";
      const heading =
        `Sales by ${group_by}${range}${shown}. Total: ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue.toFixed(2)}.` +
        (totals.orders === 0 ? " No sales in this range." : "");
      return {
        content: [{ type: "text", text: tableText(heading, ["label", "orders", "units", "revenue"], groups) }],
        structuredContent: output,
      };
    },
  );
}
