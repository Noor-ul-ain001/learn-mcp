import type { Dashboard, MyPlan, PoCard, ReorderForm, StockList, StockRow } from "../../src/widgets/contracts";

// Sample tool results for the preview host (book: MCP Apps field guide F1,
// "test the page in a test host with sample results, and check each state").
// The types come from the same contracts the tools use, so a fixture that
// no longer matches a tool's output fails `npm run typecheck`.

/** A name that would run a script if a widget ever rendered it as HTML. */
export const HOSTILE_NAME = `<img src=x onerror="document.body.dataset.pwned='yes'">`;

const row = (sku: string, name: string, on_hand: number, reorder_point: number, on_order = 0, supplier = "Karachi FMCG Traders"): StockRow => ({
  sku,
  name,
  unit: "each",
  on_hand,
  reorder_point,
  reorder_qty: reorder_point * 2,
  on_order,
  status: on_hand === 0 ? "out" : on_hand <= reorder_point ? "low" : "ok",
  unit_cost: 120 + sku.length * 15,
  supplier,
});

const rows: StockRow[] = [
  row("BISC-CTN", "Biscuits carton", 0, 20, 40),
  row("RICE-5KG", "Basmati Rice 5kg", 8, 30),
  row("XSS-1", HOSTILE_NAME, 3, 10),
  row("OIL-1L", "Cooking Oil 1L", 64, 40, 0, "Punjab Oil Mills"),
  row("TEA-450", "Black Tea 450g", 120, 25),
  row("SUGAR-1KG", "Sugar 1kg", 210, 80, 400),
];

export const stockPage1: StockList = { currency: "PKR", products: rows, low_stock_count: 3, nextCursor: "page-2" };
export const stockPage2: StockList = { currency: "PKR", products: [row("SALT-800", "Iodised Salt 800g", 95, 30)], low_stock_count: 3, nextCursor: null };
export const stockLow: StockList = { currency: "PKR", products: rows.filter((r) => r.status !== "ok"), low_stock_count: 3, nextCursor: null };
export const stockEmpty: StockList = { currency: "PKR", products: [], low_stock_count: 0, nextCursor: null };

export const reorderForm: ReorderForm = {
  currency: "PKR",
  selected_supplier: "Karachi FMCG Traders",
  suppliers: [
    {
      name: "Karachi FMCG Traders",
      lead_time_days: 3,
      lines: rows.filter((r) => r.status !== "ok").map((r) => ({ sku: r.sku, name: r.name, unit: r.unit, on_hand: r.on_hand, reorder_point: r.reorder_point, on_order: r.on_order, suggested_qty: Math.max(0, r.reorder_qty - r.on_hand - r.on_order), unit_cost: r.unit_cost })),
    },
    { name: "Punjab Oil Mills", lead_time_days: 5, lines: [{ sku: "GHEE-1KG", name: "Banaspati Ghee 1kg", unit: "tin", on_hand: 4, reorder_point: 12, on_order: 0, suggested_qty: 24, unit_cost: 540 }] },
  ],
};

export function poCard(status: PoCard["status"], supplier = "Karachi FMCG Traders"): PoCard {
  const lines = [
    { line_no: 1, sku: "RICE-5KG", name: "Basmati Rice 5kg", quantity: 52, unit_cost: 1500, line_total: 78000, received: status === "received" ? 52 : null },
    { line_no: 2, sku: "XSS-1", name: HOSTILE_NAME, quantity: 17, unit_cost: 200, line_total: 3400, received: status === "received" ? 17 : null },
  ];
  return {
    po_number: "PO-0003",
    status,
    supplier: { name: supplier, email: "orders@example.com", lead_time_days: 3 },
    lines,
    total: 81400,
    currency: "PKR",
    note: "Before Eid, please.",
    created_at: "2026-12-08T09:12:00Z",
    decided_at: status === "pending_approval" ? null : "2026-12-08T10:00:00Z",
    sent_at: status === "sent" || status === "received" ? "2026-12-08T10:00:01Z" : null,
    expected_on: status === "sent" || status === "received" ? "2026-12-11" : null,
    received_at: status === "received" ? "2026-12-11T08:30:00Z" : null,
    reminders: 0,
    overdue: false,
    reason: status === "rejected" ? "Too much rice: we have a delivery coming." : null,
    next_step:
      status === "pending_approval" ? "A manager approves or rejects it; it expires after 7 days." : status === "sent" ? "Record the delivery when it arrives." : status === "received" ? "Done: the delivery is in stock." : "Nothing more happens to this order.",
    can_decide: status === "pending_approval",
    can_receive: status === "sent",
  };
}

export const dashboard: Dashboard = {
  currency: "PKR",
  kpis: { stock_value: 1_284_350.5, products: 16, low_stock: 3, out_of_stock: 1, open_pos: 2, overdue_pos: 0 },
  low_stock: rows.filter((r) => r.status !== "ok"),
  open_pos: [
    { po_number: "PO-0002", supplier: "Karachi FMCG Traders", status: "sent", expected_on: "2026-12-12", total: 64000, overdue: false },
    { po_number: "PO-0003", supplier: HOSTILE_NAME, status: "pending_approval", expected_on: null, total: 81400, overdue: false },
  ],
  movement_trend: Array.from({ length: 14 }, (_, i) => ({ day: `2026-11-${String(26 + i > 30 ? i - 4 : 26 + i).padStart(2, "0")}`, units_in: i % 5 === 0 ? 120 : 0, units_out: 20 + ((i * 7) % 15) })),
};

export const myPlan: MyPlan = {
  plan: { plan_id: "free", name: "Free", price: "$0", monthly_units: 300, features: [], status: "active" },
  usage: { period: "2026-12", used: 212, limit: 300, remaining: 88, resets_at: "2027-01-01T00:00:00Z" },
  plans: [
    { plan_id: "free", name: "Free", price: "$0", monthly_units: 300, features: [] },
    { plan_id: "pro", name: "Pro", price: "$29 a month", monthly_units: 4000, features: ["purchasing"] },
    { plan_id: "team", name: "Team", price: "$79 a month", monthly_units: 20000, features: ["purchasing"] },
  ],
  upgrade_hint: "A manager can upgrade by asking in the chat, for example \"upgrade us to Pro\".",
};
