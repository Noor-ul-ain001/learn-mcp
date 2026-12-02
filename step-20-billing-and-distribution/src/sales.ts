// Sales data ke read-only tools ki SQL. Har query hamari likhi aur review ki hui hai, aur
// company hamesha $1 parameter ke zariye aati hai (verified token se), kabhi model se nahi.
// Model sirf ek naam (enum) chunta hai, SQL kabhi nahi bhejta.
import type { Client } from "pg";

export type Row = Record<string, string | number | null>;

// Revenue = quantity × sale price (order_items.unit_price, jo bechne ke waqt ki price hai).
export const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";

type Question = { title: string; description: string; sql: string; usesLimit?: boolean };

export const QUESTIONS = {
  monthly_revenue: {
    title: "Monthly revenue",
    description: "Revenue, orders and units for each month, oldest first.",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, ${REVENUE} AS revenue,
                 count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units
            FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE o.org_id = $1
           GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    title: "Top products",
    description: "Products ranked by revenue, with units sold.",
    usesLimit: true,
    sql: `SELECT p.name AS product, c.name AS category, ${REVENUE} AS revenue, sum(i.quantity)::int AS units
            FROM order_items i
            JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
            JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE i.org_id = $1
           GROUP BY p.name, c.name ORDER BY revenue DESC LIMIT $2`,
  },
  best_customers: {
    title: "Best customers",
    description: "Customers ranked by revenue, with their number of orders and last order date.",
    usesLimit: true,
    sql: `SELECT cu.name AS customer, cu.city, ${REVENUE} AS revenue,
                 count(DISTINCT o.order_id)::int AS orders, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
            FROM customers cu
            JOIN orders o      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
            JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE cu.org_id = $1
           GROUP BY cu.name, cu.city ORDER BY revenue DESC LIMIT $2`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "Revenue and share of total for each product category.",
    sql: `SELECT c.name AS category, ${REVENUE} AS revenue,
                 round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) OVER (), 1)::float8 AS percent
            FROM order_items i
            JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
            JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE i.org_id = $1
           GROUP BY c.name ORDER BY revenue DESC`,
  },
  revenue_by_city: {
    title: "Revenue by city",
    description: "Revenue and number of customers for each customer city.",
    sql: `SELECT cu.city, ${REVENUE} AS revenue, count(DISTINCT cu.customer_id)::int AS customers
            FROM customers cu
            JOIN orders o      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
            JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE cu.org_id = $1
           GROUP BY cu.city ORDER BY revenue DESC`,
  },
  average_order_value: {
    title: "Average order value",
    description: "Total revenue, number of orders and the average value of one order.",
    sql: `SELECT ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders,
                 round(sum(i.quantity * i.unit_price) / nullif(count(DISTINCT o.order_id), 0), 2)::float8 AS average_order_value
            FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE o.org_id = $1`,
  },
  orders_per_customer: {
    title: "Orders per customer",
    description: "How often each customer orders: number of orders, first and last order date.",
    sql: `SELECT cu.name AS customer, count(o.order_id)::int AS orders,
                 to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
            FROM customers cu
            LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
           WHERE cu.org_id = $1
           GROUP BY cu.name ORDER BY orders DESC, customer`,
  },
  slow_moving_products: {
    title: "Slow-moving products",
    description: "Products that sold the fewest units (including products never sold), slowest first.",
    usesLimit: true,
    sql: `SELECT p.name AS product, coalesce(sum(i.quantity), 0)::int AS units,
                 to_char(max(o.order_date), 'YYYY-MM-DD') AS last_sold
            FROM products p
            LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
            LEFT JOIN orders o      ON o.org_id = i.org_id AND o.order_id = i.order_id
           WHERE p.org_id = $1
           GROUP BY p.name ORDER BY units, product LIMIT $2`,
  },
  price_changes: {
    title: "Price changes",
    description: "Products sold at more than one price, with today's list price. Past sales keep the price they were sold at.",
    sql: `SELECT p.name AS product, p.list_price::float8 AS list_price,
                 min(i.unit_price)::float8 AS lowest_sale_price, max(i.unit_price)::float8 AS highest_sale_price
            FROM products p
            JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
           WHERE p.org_id = $1
           GROUP BY p.name, p.list_price
          HAVING min(i.unit_price) <> max(i.unit_price)
           ORDER BY product`,
  },
  inactive_customers: {
    title: "Inactive customers",
    description: "Customers with no order in the 90 days before the company's latest order date.",
    sql: `WITH latest AS (SELECT max(order_date) AS d FROM orders WHERE org_id = $1)
          SELECT cu.name AS customer, cu.city, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
                 ((SELECT d FROM latest) - max(o.order_date))::int AS days_since
            FROM customers cu
            JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
           WHERE cu.org_id = $1
           GROUP BY cu.name, cu.city
          HAVING max(o.order_date) < (SELECT d FROM latest) - 90
           ORDER BY last_order`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export async function answerQuestion(db: Client, orgId: string, name: QuestionName, limit: number): Promise<Row[]> {
  const q: Question = QUESTIONS[name];
  const params = q.usesLimit ? [orgId, limit] : [orgId];
  return (await db.query<Row>(q.sql, params)).rows;
}

// ───────────── describe_schema ─────────────

export type TableInfo = {
  table: string;
  rowsInYourCompany: number;
  columns: { name: string; type: string; nullable: boolean }[];
  constraints: { name: string; definition: string }[];
};

const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

export async function describeSchema(db: Client, orgId: string): Promise<TableInfo[]> {
  const cols = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1)
      ORDER BY table_name, ordinal_position`,
    [BUSINESS_TABLES],
  );
  const cons = await db.query<{ table_name: string; name: string; definition: string }>(
    `SELECT t.relname AS table_name, c.conname AS name, pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = ANY($1) AND c.contype IN ('p', 'f', 'u', 'c')
      ORDER BY t.relname, c.contype DESC, c.conname`,
    [BUSINESS_TABLES],
  );
  // Table naam hamari apni fixed list se aate hain, user se nahi, is liye yahan unhein SQL mein likhna safe hai.
  const counts = await db.query<Record<string, number>>(
    `SELECT ${BUSINESS_TABLES.map((t) => `(SELECT count(*)::int FROM ${t} WHERE org_id = $1) AS ${t}`).join(", ")}`,
    [orgId],
  );
  return BUSINESS_TABLES.map((table) => ({
    table,
    rowsInYourCompany: counts.rows[0][table],
    columns: cols.rows
      .filter((c) => c.table_name === table)
      .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
    constraints: cons.rows.filter((c) => c.table_name === table).map(({ name, definition }) => ({ name, definition })),
  }));
}

// ───────────── compare_designs ─────────────
// staging.flat_sales woh sample spreadsheet hai jis se har company ka demo data seed hota hai.
// Is mein kisi company ka apna data nahi, is liye ise sab ko dikhana safe hai. Normalized taraf
// hamesha sirf caller ki company ($1) se aati hai.

type Comparison = { title: string; flatSql: string; normalizedSql: string; explain: (flat: Row[], normalized: Row[]) => string[] };

export const COMPARISONS = {
  customer_cities: {
    title: "Each customer's city",
    flatSql: `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ' / ') AS cities, count(*)::int AS rows
                FROM staging.flat_sales GROUP BY customer_name ORDER BY customer_name`,
    normalizedSql: `SELECT name AS customer, city FROM customers WHERE org_id = $1 ORDER BY name`,
    explain: (flat) =>
      flat
        .filter((r) => String(r.cities).includes(" / "))
        .map((r) => `Update anomaly: the spreadsheet gives ${r.customer} more than one city (${r.cities}), because the city is repeated on ${r.rows} rows and only some were changed. The customers table stores it once.`),
  },
  customer_emails: {
    title: "Each customer's email",
    flatSql: `SELECT customer_name AS customer, string_agg(DISTINCT customer_email, ' / ') AS emails, count(*)::int AS rows
                FROM staging.flat_sales GROUP BY customer_name ORDER BY customer_name`,
    normalizedSql: `SELECT name AS customer, email FROM customers WHERE org_id = $1 ORDER BY name`,
    explain: (flat) =>
      flat
        .filter((r) => String(r.emails).includes(" / "))
        .map((r) => `Update anomaly: ${r.customer} has more than one email in the spreadsheet (${r.emails}), from a typo on one row. The customers table has one email per customer, and UNIQUE (org_id, email) stops duplicates.`),
  },
  product_prices: {
    title: "Product prices",
    flatSql: `SELECT product_name AS product, string_agg(DISTINCT unit_price, ' / ') AS prices_in_sheet
                FROM staging.flat_sales GROUP BY product_name ORDER BY product_name`,
    normalizedSql: `SELECT p.name AS product, p.list_price::float8 AS list_price,
                           string_agg(DISTINCT i.unit_price::text, ' / ') AS prices_sold_at
                      FROM products p LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
                     WHERE p.org_id = $1 GROUP BY p.name, p.list_price ORDER BY p.name`,
    explain: (flat) => {
      const notes = flat
        .filter((r) => String(r.product).includes(","))
        .map((r) => `1NF violation: one cell lists several products ("${r.product}"), so the sheet can't give each product a price.`);
      notes.push(
        "In the normalized design, list_price on products is today's catalog price, and order_items.unit_price keeps the price each sale was made at. That copy breaks 3NF on purpose, so changing the catalog never rewrites past revenue.",
      );
      return notes;
    },
  },
  revenue_total: {
    title: "Total revenue",
    flatSql: `SELECT round(sum(unit_price::numeric * quantity::numeric) FILTER (WHERE unit_price !~ ','), 2)::float8 AS revenue_from_readable_rows,
                     count(*) FILTER (WHERE unit_price ~ ',')::int AS rows_that_cannot_be_summed
                FROM staging.flat_sales`,
    normalizedSql: `SELECT round(sum(quantity * unit_price), 2)::float8 AS revenue FROM order_items WHERE org_id = $1`,
    explain: (flat, normalized) => [
      `The spreadsheet can only add up ${flat[0]?.revenue_from_readable_rows} directly: ${flat[0]?.rows_that_cannot_be_summed} rows hold several prices in one cell ("2450, 560"), which breaks 1NF and can't be multiplied. The normalized tables give ${normalized[0]?.revenue} for your company.`,
    ],
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export async function compareDesigns(db: Client, orgId: string, name: ComparisonName) {
  const c: Comparison = COMPARISONS[name];
  const flat = (await db.query<Row>(c.flatSql)).rows;
  const normalized = (await db.query<Row>(c.normalizedSql, [orgId])).rows;
  return { comparison: name, title: c.title, flat, normalized, findings: c.explain(flat, normalized) };
}

/** Rows ko chhoti text table mein, model ke liye. Bohat rows hon to pehli kuch hi. */
export function rowsToText(rows: Row[], max = 15): string {
  if (rows.length === 0) return "(no rows)";
  const lines = rows.slice(0, max).map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${v ?? "—"}`).join(", "));
  if (rows.length > max) lines.push(`… and ${rows.length - max} more row(s) in structuredContent.`);
  return lines.join("\n");
}
