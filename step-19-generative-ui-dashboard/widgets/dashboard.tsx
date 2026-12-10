import { createRoot } from "react-dom/client";
import { dashboardSchema, type Dashboard, type DashboardBlock } from "../src/widgets/contracts";
import { BarList, Card, ColumnChart, DataTable, KpiCards } from "./lib";
import { Frame, StatusView } from "./shared/ui";
import { count, money, useToolResult } from "./shared/use-tool-result";

// The Dashboard widget (step 19), shown with show_sales_dashboard results.
// It draws whatever blocks the model chose, in its order, each with one
// library component. It can't draw anything else: an unknown block fails the
// schema check in useToolResult and shows an error instead.

const TITLES: Record<DashboardBlock["kind"], string> = {
  kpis: "At a glance",
  monthly_trend: "Revenue by month",
  top_products: "Top products",
  top_customers: "Top customers",
  recent_orders: "Newest orders",
};

function Block({ block }: { block: DashboardBlock }) {
  switch (block.kind) {
    case "kpis": {
      const k = block.kpis;
      return (
        <KpiCards
          items={[
            { label: "Revenue", value: money(k.revenue) },
            { label: "Orders", value: count(k.orders) },
            { label: "Units", value: count(k.units) },
            { label: "Customers", value: count(k.customers) },
            { label: "Average order", value: money(k.average_order) },
          ]}
        />
      );
    }
    case "monthly_trend":
      return block.groups.length ? <ColumnChart groups={block.groups} height={160} /> : <p className="notice">No sales in this range.</p>;
    case "top_products":
    case "top_customers":
      return block.groups.length ? <BarList groups={block.groups} label={TITLES[block.kind]} /> : <p className="notice">No sales in this range.</p>;
    case "recent_orders":
      return block.orders.length ? (
        <DataTable
          rows={block.orders}
          rowKey={(o) => o.order_no}
          columns={[
            { header: "Order", cell: (o) => o.order_no },
            { header: "Date", cell: (o) => o.order_date },
            { header: "Customer", cell: (o) => o.customer },
            { header: "Total", cell: (o) => money(o.total), numeric: true },
          ]}
        />
      ) : (
        <p className="notice">No orders in this range.</p>
      );
  }
}

function DashboardView() {
  const { state, connectionError } = useToolResult<Dashboard>("Dashboard", dashboardSchema);
  if (state.status !== "ready") return <Frame title="Sales dashboard"><StatusView state={state} connectionError={connectionError} waiting="Building your dashboard…" /></Frame>;
  const d = state.data;
  const period = d.from || d.to ? `${d.from ?? "the start"} to ${d.to ?? "today"}` : "All time";
  return (
    <Frame title={d.title} subtitle={period}>
      <div className="dashboard">
        {d.blocks.map((block) => (
          <Card key={block.kind} title={TITLES[block.kind]}>
            <Block block={block} />
          </Card>
        ))}
      </div>
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<DashboardView />);
