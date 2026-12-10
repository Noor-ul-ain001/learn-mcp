import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type TenantQuery } from "../db";
import { checkRange, dateRangeShape } from "../sales/filters";
import { LINES } from "../sales/questions";
import { logToolFailure, toolError } from "../tool-errors";
import {
  DASHBOARD_BLOCK_MEANING,
  DASHBOARD_BLOCKS,
  dashboardSchema,
  WIDGET_URIS,
  type Dashboard,
  type DashboardBlock,
  type DashboardBlockKind,
  type Kpis,
} from "../widgets/contracts";

// Step 19: the intent-driven dashboard (book lesson 20.10).
//
// The user says what they want to know ("how did we do this month?", "who
// are our best customers?"); the model turns that intent into a short list of
// APPROVED blocks; this tool fills each block with live data for the caller's
// company, in ONE transaction, and the Dashboard widget draws each block with
// a component from the widget library. The model chooses what to show, never
// how: no HTML, no styles, no SQL, no company id.

const TOP = 5;
const MONTHS = 12;

const blockList = DASHBOARD_BLOCKS.map((b) => `${b} (${DASHBOARD_BLOCK_MEANING[b]})`).join("; ");

const inputSchema = z.object({
  blocks: z
    .array(z.enum(DASHBOARD_BLOCKS))
    .min(1)
    .max(4)
    .refine((b) => new Set(b).size === b.length, { message: "Each block at most once." })
    .describe(`The blocks that answer the user's question, most important first, one to four of: ${blockList}.`),
  title: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe('A short heading in the user\'s words, such as "This month at a glance". Default "Sales dashboard".'),
  ...dateRangeShape,
});

// The same lines and range filter as get_sales_summary, so numbers agree
// across tools. $1 is the company (from the token), $2 and $3 the range.
const RANGE = "i.org_id = $1 and ($2::date is null or o.order_date >= $2::date) and ($3::date is null or o.order_date <= $3::date)";

type Group = { label: string; orders: number; units: number; revenue: number };

async function topBy(query: TenantQuery, range: unknown[], label: string, join: string): Promise<Group[]> {
  return query<Group>(
    `select ${label} as label,
            count(distinct o.order_id)::int as orders,
            sum(i.quantity)::int as units,
            sum(i.quantity * i.unit_price)::float8 as revenue
     from ${LINES}
     ${join}
     where ${RANGE}
     group by 1
     order by revenue desc, label
     limit ${TOP}`,
    range,
  );
}

// One query per block kind. Fixed SQL chosen by the enum: no input text
// ever becomes SQL.
const FILL: Record<DashboardBlockKind, (query: TenantQuery, range: unknown[]) => Promise<DashboardBlock>> = {
  async kpis(query, range) {
    const [row] = await query<Omit<Kpis, "average_order">>(
      `select coalesce(sum(i.quantity * i.unit_price), 0)::float8 as revenue,
              count(distinct o.order_id)::int as orders,
              coalesce(sum(i.quantity), 0)::int as units,
              count(distinct o.customer_id)::int as customers
       from ${LINES}
       where ${RANGE}`,
      range,
    );
    const k = row!;
    return { kind: "kpis", kpis: { ...k, average_order: k.orders ? Math.round((k.revenue / k.orders) * 100) / 100 : 0 } };
  },
  async monthly_trend(query, range) {
    const rows = await query<Group>(
      `select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as label,
              count(distinct o.order_id)::int as orders,
              sum(i.quantity)::int as units,
              sum(i.quantity * i.unit_price)::float8 as revenue
       from ${LINES}
       where ${RANGE}
       group by 1
       order by label desc
       limit ${MONTHS}`,
      range,
    );
    return { kind: "monthly_trend", groups: rows.reverse() };
  },
  async top_products(query, range) {
    return { kind: "top_products", groups: await topBy(query, range, "p.name", "join products p on p.org_id = i.org_id and p.product_id = i.product_id") };
  },
  async top_customers(query, range) {
    return { kind: "top_customers", groups: await topBy(query, range, "cu.name", "join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id") };
  },
  async recent_orders(query, range) {
    const orders = await query<Extract<DashboardBlock, { kind: "recent_orders" }>["orders"][number]>(
      `select o.order_no,
              to_char(o.order_date, 'YYYY-MM-DD') as order_date,
              cu.name as customer,
              cu.city,
              count(i.line_no)::int as lines,
              sum(i.quantity)::int as units,
              sum(i.quantity * i.unit_price)::float8 as total
       from orders o
       join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
       join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
       where ${RANGE}
       group by o.order_id, o.order_no, o.order_date, cu.name, cu.city
       order by o.order_date desc, o.order_id desc
       limit ${TOP}`,
      range,
    );
    return { kind: "recent_orders", orders };
  },
};

/** The text answer: the same numbers as the widget, for clients that show no widget. */
function blockText(block: DashboardBlock): string {
  const list = (groups: Group[]) => groups.map((g) => `${g.label} ${g.revenue.toFixed(2)}`).join("; ") || "none";
  switch (block.kind) {
    case "kpis": {
      const k = block.kpis;
      return `Revenue ${k.revenue.toFixed(2)} from ${k.orders} orders (${k.units} units, ${k.customers} customers, average order ${k.average_order.toFixed(2)}).`;
    }
    case "monthly_trend":
      return `By month: ${list(block.groups)}.`;
    case "top_products":
      return `Top products: ${list(block.groups)}.`;
    case "top_customers":
      return `Top customers: ${list(block.groups)}.`;
    case "recent_orders":
      return `Newest orders: ${block.orders.map((o) => `${o.order_no} ${o.order_date} ${o.customer} ${o.total.toFixed(2)}`).join("; ") || "none"}.`;
  }
}

export function registerShowSalesDashboard(server: McpServer): void {
  registerAppTool(
    server,
    "show_sales_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Show an at-a-glance sales dashboard for the signed-in user's company, built from the blocks that answer the user's question. " +
        'Use it for broad or open questions such as "how are we doing?", "how did we do this month?", "give me an overview" or "what should I look at today?", ' +
        "choosing one to four blocks in order of importance and a date range for the period they mean. " +
        "For one specific chart (switchable by month, product or customer) use get_sales_summary; to browse or filter orders use list_orders; " +
        "for a written monthly review follow the monthly-sales-review skill, which uses this dashboard for its overview.",
      inputSchema,
      outputSchema: dashboardSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
    },
    async ({ blocks, title, from, to }, ctx) => {
      const rangeError = checkRange(from, to);
      if (rangeError) return toolError(rangeError);

      let filled: DashboardBlock[];
      try {
        // One transaction for every block: the numbers come from one snapshot,
        // so the KPIs and the charts always agree.
        filled = await forTenant(ctx, async (query, caller) => {
          const range = [caller.orgId, from ?? null, to ?? null];
          const out: DashboardBlock[] = [];
          for (const kind of blocks) out.push(await FILL[kind](query, range));
          return out;
        });
      } catch (error) {
        logToolFailure("show_sales_dashboard", error, ctx);
        return toolError("The sales database could not be reached just now. Try show_sales_dashboard again in a moment.");
      }

      const output: Dashboard = { title: title ?? "Sales dashboard", from: from ?? null, to: to ?? null, blocks: filled };
      const period = from || to ? ` (${from ?? "the start"} to ${to ?? "today"})` : " (all time)";
      return {
        content: [{ type: "text", text: [`${output.title}${period}.`, ...filled.map(blockText)].join("\n") }],
        structuredContent: output,
      };
    },
  );
}
