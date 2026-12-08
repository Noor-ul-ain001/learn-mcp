import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callerFrom } from "../caller";
import { readOnly } from "../db";
import { rowSchema, tableText, type Row } from "../sales/table-result";
import { logToolFailure, toolError } from "../tool-errors";

// Each comparison runs the same question two ways: against the old flat
// spreadsheet (staging.flat_sales, or staging.sales_1nf where a cell held
// several products) and against the normalized tables. The spreadsheet is
// the one sample sheet loaded by migration 0001, shared by every company; the
// normalized side is always the caller's own company ($1).

const COMPARISON_IDS = ["customer_cities", "customer_emails", "product_prices", "revenue_total"] as const;
type ComparisonId = (typeof COMPARISON_IDS)[number];

interface Comparison {
  title: string;
  meaning: string;
  /** Why the result looks the way it does, for the model to explain. */
  lesson: string;
  columns: string[];
  sql: string;
}

const COMPARISONS: Record<ComparisonId, Comparison> = {
  customer_cities: {
    title: "Each customer's city",
    meaning: "a customer listed with two cities (update anomaly)",
    lesson:
      "The spreadsheet repeats the city on every sale row, so a move typed on some rows only leaves one customer in two cities: an update anomaly. " +
      "The database stores the city once, in customers, and orders point to the customer, so it can only have one.",
    columns: ["customer", "spreadsheet_cities", "spreadsheet_rows", "database_city", "anomaly"],
    sql: `
      with sheet as (
        select customer_name,
               string_agg(distinct customer_city, ' / ' order by customer_city) as cities,
               count(distinct customer_city) as city_count,
               count(*) as sheet_rows
        from staging.flat_sales
        group by customer_name
      )
      select s.customer_name as customer, s.cities as spreadsheet_cities, s.sheet_rows::int as spreadsheet_rows,
             cu.city as database_city, (s.city_count > 1) as anomaly
      from sheet s
      left join customers cu on cu.org_id = $1 and cu.name = s.customer_name
      order by anomaly desc, customer`,
  },
  customer_emails: {
    title: "Each customer's email",
    meaning: "a customer typed with two emails (update anomaly)",
    lesson:
      "A mistyped email on some rows makes the spreadsheet think there are two customers, so a count of distinct emails is wrong. " +
      "The database keeps one email per customer, unique within the company.",
    columns: ["customer", "spreadsheet_emails", "spreadsheet_rows", "database_email", "anomaly"],
    sql: `
      with sheet as (
        select customer_name,
               string_agg(distinct customer_email, ' / ' order by customer_email) as emails,
               count(distinct customer_email) as email_count,
               count(*) as sheet_rows
        from staging.flat_sales
        group by customer_name
      )
      select s.customer_name as customer, s.emails as spreadsheet_emails, s.sheet_rows::int as spreadsheet_rows,
             cu.email as database_email, (s.email_count > 1) as anomaly
      from sheet s
      left join customers cu on cu.org_id = $1 and cu.name = s.customer_name
      order by anomaly desc, customer`,
  },
  product_prices: {
    title: "Each product's price",
    meaning: "a product sold at more than one price, and today's list price",
    lesson:
      "The spreadsheet only has the price on each sale row, so it can't say what a product costs today, and changing a price means editing old rows. " +
      "The database keeps today's price in products.list_price and the price actually charged in order_items.unit_price, so old sales keep their price.",
    columns: ["product", "spreadsheet_prices", "database_list_price", "anomaly"],
    sql: `
      with sheet as (
        select product_name,
               string_agg(distinct unit_price::text, ' / ' order by unit_price::text) as prices,
               count(distinct unit_price) as price_count
        from staging.sales_1nf
        group by product_name
      )
      select s.product_name as product, s.prices as spreadsheet_prices,
             p.list_price::float8 as database_list_price, (s.price_count > 1) as anomaly
      from sheet s
      left join products p on p.org_id = $1 and p.name = s.product_name
      order by anomaly desc, product`,
  },
  revenue_total: {
    title: "Totals counted both ways",
    meaning: "revenue, orders, customers, products and lines counted in each design",
    lesson:
      "Counting the spreadsheet gives the wrong number of customers (a mistyped email looks like a new customer) and of lines (one cell held two products). " +
      "Revenue only matches once the multi-product cells are split. The database counts each thing once.",
    columns: ["measure", "spreadsheet", "database", "same"],
    sql: `
      select measure, spreadsheet::float8, database::float8, (spreadsheet = database) as same
      from (
        select 1 as n, 'revenue' as measure,
               (select sum(quantity * unit_price) from staging.sales_1nf) as spreadsheet,
               (select coalesce(sum(quantity * unit_price), 0) from order_items where org_id = $1) as database
        union all
        select 2, 'orders',
               (select count(distinct order_no) from staging.flat_sales),
               (select count(*) from orders where org_id = $1)
        union all
        select 3, 'customers (distinct emails in the sheet)',
               (select count(distinct customer_email) from staging.flat_sales),
               (select count(*) from customers where org_id = $1)
        union all
        select 4, 'products',
               (select count(distinct product_name) from staging.sales_1nf),
               (select count(*) from products where org_id = $1)
        union all
        select 5, 'order lines (sheet rows)',
               (select count(*) from staging.flat_sales),
               (select count(*) from order_items where org_id = $1)
      ) t
      order by n`,
  },
};

const outputSchema = z.object({
  comparison: z.enum(COMPARISON_IDS),
  title: z.string(),
  lesson: z.string().describe("Why the two designs disagree."),
  columns: z.array(z.string()),
  rows: z.array(rowSchema).describe("One row per customer, product or measure. anomaly or same=false marks a disagreement."),
});
type Output = z.infer<typeof outputSchema>;

export function registerCompareDesigns(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare spreadsheet and database",
      description:
        "Run the same question against the old flat sales spreadsheet (staging.flat_sales) and the normalized tables, and list where they disagree, " +
        "with the anomaly the flat design causes. Use this when the user asks why the spreadsheet was wrong, why a customer had two cities or emails, " +
        "why prices are stored twice, or why the database is designed this way. The spreadsheet is the shared sample sheet; the database side is the user's own company.",
      inputSchema: z.object({
        comparison: z
          .enum(COMPARISON_IDS)
          .describe(COMPARISON_IDS.map((id) => `${id}: ${COMPARISONS[id].meaning}`).join("; ")),
      }),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ comparison }, ctx) => {
      const caller = callerFrom(ctx);
      const definition = COMPARISONS[comparison];

      let rows: Row[];
      try {
        rows = await readOnly((query) => query<Row>(definition.sql, [caller.orgId]));
      } catch (error) {
        logToolFailure("compare_designs", error);
        return toolError("The sales database could not be reached just now. Try compare_designs again in a moment.");
      }

      const output: Output = { comparison, title: definition.title, lesson: definition.lesson, columns: definition.columns, rows };
      return {
        content: [{ type: "text", text: `${tableText(`${definition.title}: spreadsheet vs database.`, definition.columns, rows)}\n\n${definition.lesson}` }],
        structuredContent: output,
      };
    },
  );
}
