// Step 19: intent-driven sales dashboard. Model user ki baat se "view" chunta hai, server sirf us view ke hisse
// bharta hai (chhota payload), aur dashboard widget unhi hisson ko jod kar dikhata hai.
//
//   overview     KPIs + mahine-war trend + category share + top products aur customers
//   customers    KPIs + top customers + jo customers ruk gaye (at risk)
//   products     KPIs + category share + top products + slow sellers
//   month_close  ek mahine ke KPIs + target (salesThreshold) ke muqable + us mahine ke top products/customers
//
// Har query forTenant ke andar (RLS) aur WHERE org_id = $1: company sirf verified token se, kabhi argument se nahi.
import type { Client } from "pg";
import { REVENUE } from "./sales";

export const VIEWS = ["overview", "customers", "products", "month_close"] as const;
export type View = (typeof VIEWS)[number];

export type Kpi = { key: string; label: string; value: number; unit: "PKR" | "count"; previous: number | null; deltaPct: number | null };
export type Dashboard = {
  view: View;
  title: string;
  period: { from: string; to: string; previousFrom: string; previousTo: string };
  kpis: Kpi[];
  trend?: { month: string; revenue: number; orders: number }[];
  categories?: { category: string; revenue: number; share: number }[];
  topProducts?: { name: string; revenue: number; units: number }[];
  topCustomers?: { name: string; revenue: number; orders: number }[];
  atRisk?: { customer: string; lastOrder: string; daysSince: number; lifetimeRevenue: number }[];
  slowProducts?: { name: string; units: number }[];
  target?: { threshold: number; revenue: number; pct: number; reached: boolean } | null;
};

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const parse = (s: string) => new Date(`${s}T00:00:00Z`);

/** View aur user ke diye dates se period. Pichhla period: usi lambai ka, theek pehle (delta ke liye). */
export function periodFor(view: View, today: string, opts: { from?: string; to?: string; month?: string }) {
  let from: string;
  let to: string;
  if (view === "month_close") {
    const month = opts.month ?? today.slice(0, 7);
    from = `${month}-01`;
    const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0));
    to = iso(end) > today ? today : iso(end);
  } else {
    to = opts.to ?? today;
    from = opts.from ?? `${to.slice(0, 4)}-01-01`;
  }
  const days = Math.round((parse(to).getTime() - parse(from).getTime()) / DAY) + 1;
  const previousTo = iso(new Date(parse(from).getTime() - DAY));
  const previousFrom = iso(new Date(parse(from).getTime() - days * DAY));
  return { from, to, previousFrom, previousTo };
}

const pct = (now: number, before: number | null) => (before && before > 0 ? Math.round(((now - before) / before) * 1000) / 10 : null);

async function totals(db: Client, orgId: string, from: string, to: string) {
  const r = await db.query<{ revenue: number | null; orders: number; units: number | null; customers: number }>(
    `SELECT ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units,
            count(DISTINCT o.customer_id)::int AS customers
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`,
    [orgId, from, to],
  );
  const t = r.rows[0];
  return { revenue: Number(t.revenue ?? 0), orders: t.orders, units: Number(t.units ?? 0), customers: t.customers };
}

export async function buildDashboard(
  db: Client,
  orgId: string,
  view: View,
  period: ReturnType<typeof periodFor>,
  salesThreshold: number,
): Promise<Dashboard> {
  const { from, to, previousFrom, previousTo } = period;
  const [now, before] = await Promise.all([totals(db, orgId, from, to), totals(db, orgId, previousFrom, previousTo)]);
  const avg = (t: { revenue: number; orders: number }) => (t.orders ? Math.round(t.revenue / t.orders) : 0);
  const kpis: Kpi[] = [
    { key: "revenue", label: "Revenue", value: now.revenue, unit: "PKR", previous: before.revenue, deltaPct: pct(now.revenue, before.revenue) },
    { key: "orders", label: "Orders", value: now.orders, unit: "count", previous: before.orders, deltaPct: pct(now.orders, before.orders) },
    { key: "avg", label: "Average order", value: avg(now), unit: "PKR", previous: avg(before), deltaPct: pct(avg(now), avg(before)) },
    { key: "customers", label: "Active customers", value: now.customers, unit: "count", previous: before.customers, deltaPct: pct(now.customers, before.customers) },
  ];
  const titles: Record<View, string> = {
    overview: "Sales overview",
    customers: "Customer health",
    products: "Product performance",
    month_close: `Month close · ${from.slice(0, 7)}`,
  };
  const out: Dashboard = { view, title: titles[view], period, kpis };
  const p = [orgId, from, to];

  if (view === "overview") {
    // Trend: period ke har mahine ka revenue (khaali mahine 0 ke saath, taake chart mein dikhein).
    const r = await db.query<{ month: string; revenue: number | null; orders: number }>(
      `WITH months AS (
         SELECT to_char(m, 'YYYY-MM') AS month FROM generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), interval '1 month') AS m)
       SELECT months.month, coalesce(s.revenue, 0)::float8 AS revenue, coalesce(s.orders, 0)::int AS orders FROM months
       LEFT JOIN (SELECT to_char(o.order_date, 'YYYY-MM') AS month, ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders
                    FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
                   WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date GROUP BY 1) s ON s.month = months.month
       ORDER BY months.month LIMIT 36`,
      p,
    );
    out.trend = r.rows.map((x) => ({ month: x.month, revenue: Number(x.revenue ?? 0), orders: x.orders }));
  }

  if (view === "overview" || view === "products") {
    const r = await db.query<{ category: string; revenue: number }>(
      `SELECT c.name AS category, ${REVENUE} AS revenue
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
        GROUP BY c.name ORDER BY revenue DESC LIMIT 8`,
      p,
    );
    const sum = r.rows.reduce((s, x) => s + Number(x.revenue), 0) || 1;
    out.categories = r.rows.map((x) => ({ category: x.category, revenue: Number(x.revenue), share: Math.round((Number(x.revenue) / sum) * 1000) / 10 }));
  }

  if (view !== "customers") {
    const r = await db.query<{ name: string; revenue: number; units: number }>(
      `SELECT p.name, ${REVENUE} AS revenue, sum(i.quantity)::int AS units
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
        GROUP BY p.name ORDER BY revenue DESC LIMIT 5`,
      p,
    );
    out.topProducts = r.rows.map((x) => ({ name: x.name, revenue: Number(x.revenue), units: x.units }));
  }

  if (view !== "products") {
    const r = await db.query<{ name: string; revenue: number; orders: number }>(
      `SELECT c.name, ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
        GROUP BY c.name ORDER BY revenue DESC LIMIT 5`,
      p,
    );
    out.topCustomers = r.rows.map((x) => ({ name: x.name, revenue: Number(x.revenue), orders: x.orders }));
  }

  if (view === "customers") {
    // At risk: pehle khareedte the, lekin period ke aakhri din se 45+ din se koi order nahi. Sab se qeemti pehle.
    const r = await db.query<{ customer: string; last_order: string; days_since: number; lifetime: number }>(
      `SELECT c.name AS customer, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
              ($2::date - max(o.order_date))::int AS days_since, ${REVENUE} AS lifetime
         FROM customers c
         JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id AND o.order_date <= $2::date
         JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE c.org_id = $1
        GROUP BY c.name HAVING ($2::date - max(o.order_date)) >= 45
        ORDER BY lifetime DESC LIMIT 6`,
      [orgId, to],
    );
    out.atRisk = r.rows.map((x) => ({ customer: x.customer, lastOrder: x.last_order, daysSince: x.days_since, lifetimeRevenue: Number(x.lifetime) }));
  }

  if (view === "products") {
    const r = await db.query<{ name: string; units: number }>(
      `SELECT p.name, coalesce(sum(i.quantity) FILTER (WHERE o.order_date BETWEEN $2::date AND $3::date), 0)::int AS units
         FROM products p
         LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
         LEFT JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
        WHERE p.org_id = $1
        GROUP BY p.name ORDER BY units ASC, p.name LIMIT 5`,
      p,
    );
    out.slowProducts = r.rows.map((x) => ({ name: x.name, units: x.units }));
  }

  if (view === "month_close") {
    out.target =
      salesThreshold > 0
        ? { threshold: salesThreshold, revenue: now.revenue, pct: Math.round((now.revenue / salesThreshold) * 1000) / 10, reached: now.revenue >= salesThreshold }
        : null;
  }
  return out;
}

/** Model aur bina-widget clients ke liye chhota text khulasa. */
export function dashboardText(d: Dashboard, pkr: (n: number) => string): string {
  const k = (key: string) => d.kpis.find((x) => x.key === key)!;
  const delta = (x: Kpi) => (x.deltaPct === null ? "" : ` (${x.deltaPct >= 0 ? "+" : ""}${x.deltaPct}% vs previous period)`);
  const lines = [
    `${d.title}, ${d.period.from} to ${d.period.to} (PKR):`,
    `- Revenue ${pkr(k("revenue").value)}${delta(k("revenue"))}; ${k("orders").value} orders${delta(k("orders"))}; average order ${pkr(k("avg").value)}; ${k("customers").value} active customers.`,
  ];
  if (d.topProducts?.length) lines.push(`- Top products: ${d.topProducts.map((x) => `${x.name} ${pkr(x.revenue)}`).join(", ")}.`);
  if (d.topCustomers?.length) lines.push(`- Top customers: ${d.topCustomers.map((x) => `${x.name} ${pkr(x.revenue)}`).join(", ")}.`);
  if (d.categories?.length) lines.push(`- Category share: ${d.categories.map((x) => `${x.category} ${x.share}%`).join(", ")}.`);
  if (d.atRisk) lines.push(d.atRisk.length ? `- At risk (no order for 45+ days): ${d.atRisk.map((x) => `${x.customer} (${x.daysSince} days)`).join(", ")}.` : "- No customers at risk.");
  if (d.slowProducts?.length) lines.push(`- Slowest sellers: ${d.slowProducts.map((x) => `${x.name} (${x.units} units)`).join(", ")}.`);
  if (d.view === "month_close") lines.push(d.target ? `- Target ${pkr(d.target.threshold)}: ${d.target.pct}% ${d.target.reached ? "(reached)" : "(not reached yet)"}.` : "- No monthly target set (update_company_settings sales_threshold).");
  return lines.join("\n");
}
