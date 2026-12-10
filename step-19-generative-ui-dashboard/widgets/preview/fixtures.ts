import type { CreatedOrder, Dashboard, OrderForm, OrderList, SalesGroup, SalesSummary } from "../../src/widgets/contracts";

// Sample tool results for the preview host (book: MCP Apps field guide F1,
// "test the page in a test host with sample results, and check each state").
// The types come from the same contracts the tools use, so a fixture that
// no longer matches a tool's output fails `npm run typecheck`.

/** A name that would run a script if a widget ever rendered it as HTML. */
export const HOSTILE_NAME = `<img src=x onerror="document.body.dataset.pwned='yes'">`;

const order = (n: number, customer: string, total: number) => ({
  order_no: `SO-${String(n).padStart(4, "0")}`,
  order_date: `2026-11-${String(n - 280).padStart(2, "0")}`,
  customer,
  city: customer === HOSTILE_NAME ? "Testabad" : "Karachi",
  lines: 1 + (n % 3),
  units: 4 + (n % 9),
  total,
});

export const ordersPage1: OrderList = {
  orders: [order(305, "Karachi Foods", 4480), order(304, HOSTILE_NAME, 1120), order(303, "Lahore Mart", 9875.5)],
  nextCursor: "page-2",
};
export const ordersPage2: OrderList = { orders: [order(302, "Quetta Traders", 2240), order(301, "Karachi Foods", 560)], nextCursor: null };
export const ordersEmpty: OrderList = { orders: [], nextCursor: null };

const months = Array.from({ length: 12 }, (_, i) => ({
  label: `2026-${String(i + 1).padStart(2, "0")}`,
  orders: 20 + ((i * 7) % 13),
  units: 300 + ((i * 53) % 170),
  revenue: 180_000 + ((i * 37_123) % 120_000),
}));
export function sales(group_by: SalesGroup): SalesSummary {
  const groups =
    group_by === "month"
      ? months
      : (group_by === "product" ? ["Basmati Rice 5kg", "Cooking Oil 1L", "Red Lentils 1kg", "Saffron 1g"] : ["Karachi Foods", "Lahore Mart", HOSTILE_NAME]).map(
          (label, i) => ({ label, orders: 40 - i * 9, units: 900 - i * 200, revenue: 950_000 - i * 210_000 }),
        );
  return {
    group_by,
    from: "2026-01-01",
    to: "2026-12-31",
    groups,
    groups_in_range: groups.length + (group_by === "month" ? 0 : 3),
    totals: { orders: 305, units: 4210, revenue: 2_861_430 },
  };
}

export const orderForm: OrderForm = {
  currency: "PKR",
  customers: [
    { name: "Karachi Foods", city: "Karachi" },
    { name: "Lahore Mart", city: "Lahore" },
    { name: HOSTILE_NAME, city: "Testabad" },
  ],
  products: [
    { name: "Basmati Rice 5kg", sku: "RICE-5KG", list_price: 2150 },
    { name: "Cooking Oil 1L", sku: "OIL-1L", list_price: 560 },
    { name: "Saffron 1g", sku: "SAF-1G", list_price: 1800 },
  ],
  draft: { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 2 }] },
  unmatched: ["Unicorn Milk"],
};

export function created(customer: string, items: Array<{ product: string; quantity: number }>): CreatedOrder {
  const lines = items.map((item, i) => {
    const price = orderForm.products.find((p) => p.name === item.product)?.list_price ?? 0;
    return { line_no: i + 1, product: item.product, quantity: item.quantity, unit_price: price, line_total: price * item.quantity };
  });
  return { order_no: "SO-0306", order_date: "2026-12-09", customer, city: "Karachi", lines, total: lines.reduce((s, l) => s + l.line_total, 0) };
}

/** Step 19: a dashboard with every block, one hostile customer name included. */
export const dashboard: Dashboard = {
  title: "This year at a glance",
  from: "2026-01-01",
  to: "2026-12-31",
  blocks: [
    { kind: "kpis", kpis: { revenue: 2_861_430, orders: 305, units: 4210, customers: 41, average_order: 9381.74 } },
    { kind: "monthly_trend", groups: months },
    { kind: "top_customers", groups: sales("customer").groups },
    { kind: "recent_orders", orders: ordersPage1.orders },
  ],
};