import { withTenant, type TenantQuery } from "../db";
import type { TenantContext } from "../tenant";
import type { ReportStage, ReportSummary } from "./contracts";

// Every read and write of a sales report, each in its own withTenant()
// transaction (row-level security, the company set per transaction). Used by
// the tools and by the Workflow's steps.

const clip = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text);
export const FINAL: ReportStage[] = ["published", "refused", "expired", "failed", "cancelled"];

export async function createReport(caller: TenantContext, reportId: string, year: number, toYear = year): Promise<void> {
  await withTenant(
    caller,
    (query) => query("insert into sales_reports (org_id, report_id, started_by, year, to_year) values ($1, $2, $3, $4, $5)", [caller.orgId, reportId, caller.userId, year, toYear]),
    { write: true },
  );
}

/** How many orders a report from `year` to `toYear` would read. */
export async function countOrders(caller: TenantContext, year: number, toYear: number): Promise<number> {
  const [row] = await withTenant(caller, (query) =>
    query<{ n: number }>("select count(*)::int as n from orders where org_id = $1 and order_date >= make_date($2, 1, 1) and order_date < make_date($3 + 1, 1, 1)", [caller.orgId, year, toYear]),
  );
  return row!.n;
}

/**
 * Moves a report on to `stage`, unless it already reached a final stage. Sets
 * fixed values only, so a retried step writes the same row again.
 */
export async function setStage(
  caller: TenantContext,
  reportId: string,
  stage: ReportStage,
  extra: { summary?: ReportSummary; reason?: string; approvedBy?: string; progress?: string } = {},
): Promise<boolean> {
  const rows = await withTenant(
    caller,
    (query) =>
      query(
        `update sales_reports
            set stage = $3,
                summary = coalesce($4::jsonb, summary),
                reason = coalesce($5, reason),
                approved_by = coalesce($6, approved_by),
                progress = coalesce($8, progress),
                published_at = case when $3 = 'published' then coalesce(published_at, now()) else published_at end,
                updated_at = now()
          where org_id = $1 and report_id = $2 and stage <> all($7::text[])
          returning report_id`,
        [caller.orgId, reportId, stage, extra.summary ? JSON.stringify(extra.summary) : null, extra.reason ? clip(extra.reason) : null, extra.approvedBy ?? null, FINAL, extra.progress ?? null],
      ),
    { write: true },
  );
  return rows.length > 0;
}

export interface ReportRow {
  report_id: string;
  year: number;
  to_year: number;
  progress: string | null;
  updated_at: string;
  stage: ReportStage;
  started_by: string;
  approved_by: string | null;
  reason: string | null;
  summary: ReportSummary | null;
  started_at: string;
  published_at: string | null;
}

/**
 * One report of the caller's company (any member may see it), or the
 * company's latest; null if none. With `ownOnly`, only a report the caller
 * started (MCP tasks, step 14: a task belongs to whoever started it).
 */
export async function readReport(caller: TenantContext, reportId: string | null, ownOnly = false): Promise<ReportRow | null> {
  return withTenant(caller, async (query: TenantQuery) => {
    const [row] = await query<ReportRow & Record<string, unknown>>(
      `select report_id::text, year, coalesce(to_year, year) as to_year, progress, stage, started_by, approved_by, reason, summary,
              to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at,
              to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as started_at,
              to_char(published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as published_at
         from sales_reports
        where org_id = $1 and ($2::uuid is null or report_id = $2::uuid) and (not $3 or started_by = $4)
        order by created_at desc
        limit 1`,
      [caller.orgId, reportId, ownOnly, caller.userId],
    );
    return row ?? null;
  });
}

/** Partial totals from one page of orders: what a "read orders page N" step saves. */
export interface PageTotals {
  orders: number;
  lines: number;
  revenue: number;
  months: Record<string, { revenue: number; orders: number }>;
  products: Record<string, { revenue: number; quantity: number }>;
  customers: Record<string, { revenue: number; quantity: number }>;
  /** The last order id read; the next page starts after it. */
  lastOrderId: number;
  done: boolean;
}

export const ORDERS_PER_PAGE = 100;

/**
 * Reads one page of the year's orders (keyset paging on order_id, so a page
 * never shifts when rows are added) and returns their partial totals. Only
 * reads, so a retried step simply reads the same page again.
 */
export async function readPage(caller: TenantContext, year: number, toYear: number, afterOrderId: number): Promise<PageTotals> {
  const rows = await withTenant(caller, (query) =>
    query<{ order_id: number; month: string; customer: string; product: string; quantity: number; amount: number }>(
      `with page as (
         select order_id, customer_id, order_date from orders
          where org_id = $1 and order_date >= make_date($2, 1, 1) and order_date < make_date($5 + 1, 1, 1) and order_id > $3
          order by order_id
          limit $4
       )
       select pg.order_id, to_char(pg.order_date, 'YYYY-MM') as month, cu.name as customer, p.name as product,
              i.quantity, (i.quantity * i.unit_price)::float8 as amount
         from page pg
         join customers cu on cu.org_id = $1 and cu.customer_id = pg.customer_id
         join order_items i on i.org_id = $1 and i.order_id = pg.order_id
         join products p on p.org_id = $1 and p.product_id = i.product_id
        order by pg.order_id, i.line_no`,
      [caller.orgId, year, afterOrderId, ORDERS_PER_PAGE, toYear],
    ),
  );
  const totals: PageTotals = { orders: 0, lines: 0, revenue: 0, months: {}, products: {}, customers: {}, lastOrderId: afterOrderId, done: true };
  const seen = new Set<number>();
  for (const r of rows) {
    if (!seen.has(r.order_id)) {
      seen.add(r.order_id);
      totals.orders++;
      (totals.months[r.month] ??= { revenue: 0, orders: 0 }).orders++;
    }
    totals.lines++;
    totals.revenue += r.amount;
    totals.months[r.month]!.revenue += r.amount;
    const p = (totals.products[r.product] ??= { revenue: 0, quantity: 0 });
    p.revenue += r.amount;
    p.quantity += r.quantity;
    const c = (totals.customers[r.customer] ??= { revenue: 0, quantity: 0 });
    c.revenue += r.amount;
    c.quantity += r.quantity;
    totals.lastOrderId = r.order_id;
  }
  totals.done = seen.size < ORDERS_PER_PAGE;
  return totals;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Merges the pages into the finished report. Pure: the same pages give the same report. */
export function summarize(year: number, toYear: number, pages: PageTotals[]): ReportSummary {
  const months = new Map<string, { revenue: number; orders: number }>();
  const products = new Map<string, { revenue: number; quantity: number }>();
  const customers = new Map<string, { revenue: number; quantity: number }>();
  const add = <T extends Record<string, number>>(into: Map<string, T>, from: Record<string, T>) => {
    for (const [name, v] of Object.entries(from)) {
      const t = into.get(name) ?? (Object.fromEntries(Object.keys(v).map((k) => [k, 0])) as T);
      for (const k of Object.keys(v) as Array<keyof T>) (t[k] as number) += v[k] as number;
      into.set(name, t);
    }
  };
  for (const page of pages) {
    add(months, page.months);
    add(products, page.products);
    add(customers, page.customers);
  }
  const top = (m: Map<string, { revenue: number; quantity: number }>) =>
    [...m]
      .map(([name, v]) => ({ name, revenue: round(v.revenue), quantity: v.quantity }))
      .sort((a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name))
      .slice(0, 10);
  return {
    year,
    to_year: toYear,
    orders: pages.reduce((n, p) => n + p.orders, 0),
    lines: pages.reduce((n, p) => n + p.lines, 0),
    revenue: round(pages.reduce((n, p) => n + p.revenue, 0)),
    by_month: Array.from({ length: 12 * (toYear - year + 1) }, (_, i) => {
      const month = `${year + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
      const m = months.get(month);
      return { month, revenue: round(m?.revenue ?? 0), orders: m?.orders ?? 0 };
    }),
    top_products: top(products),
    top_customers: top(customers),
  };
}
