import { createRoot } from "react-dom/client";
import { dashboardSchema, type Dashboard } from "../src/widgets/contracts";
import { Card, Gauge, KpiCards, Pill, StockPill, TrendBars } from "./lib";
import { Frame, StatusView } from "./shared/ui";
import { count, money, useToolResult } from "./shared/use-tool-result";

// The inventory dashboard, shown with show_inventory_dashboard: the numbers
// that say whether the stockroom needs attention today, the products to
// reorder first, the open purchase orders, and 14 days of stock in and out.
// Read-only; the buttons only ask in the chat.

function DashboardView() {
  const { app, state, connectionError } = useToolResult<Dashboard>("Inventory dashboard", dashboardSchema);
  if (state.status !== "ready") return <Frame eyebrow="Overview" title="Stockroom today"><StatusView state={state} connectionError={connectionError} waiting="Building the dashboard…" /></Frame>;
  const d = state.data;
  const k = d.kpis;
  const ask = (text: string) => void app?.sendMessage({ role: "user", content: [{ type: "text", text }] }).catch(() => {});

  return (
    <Frame eyebrow="Overview" title="Stockroom today" subtitle={`${count(k.products)} products · values in ${d.currency}`}>
      <div className="stack">
        <KpiCards
          items={[
            { label: "Stock value", value: money(k.stock_value), tone: "info" },
            { label: "Low stock", value: count(k.low_stock), tone: k.low_stock ? "warn" : "ok" },
            { label: "Out of stock", value: count(k.out_of_stock), tone: k.out_of_stock ? "bad" : "ok" },
            { label: "Open POs", value: count(k.open_pos), tone: "info" },
            { label: "Overdue POs", value: count(k.overdue_pos), tone: k.overdue_pos ? "bad" : "ok" },
          ]}
        />
        <div className="grid-2">
          <Card title="Reorder first" aside={d.low_stock.length && app ? <button type="button" className="link" onClick={() => ask("Open the reorder form for the products that are low or out of stock.")}>Reorder</button> : undefined}>
            {d.low_stock.length === 0 ? (
              <p className="muted">Everything is above its reorder point.</p>
            ) : (
              <ul className="list">
                {d.low_stock.map((p) => (
                  <li key={p.sku}>
                    <span className="grow">{p.name}</span>
                    <span className="mono">{count(p.on_hand)}/{count(p.reorder_point)}</span>
                    <Gauge row={p} />
                    <StockPill status={p.status} />
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card title="Open purchase orders">
            {d.open_pos.length === 0 ? (
              <p className="muted">No open purchase orders.</p>
            ) : (
              <ul className="list">
                {d.open_pos.map((po) => (
                  <li key={po.po_number}>
                    <button type="button" className="link mono" onClick={() => ask(`Show me ${po.po_number}.`)} disabled={!app}>{po.po_number}</button>
                    <span className="grow">{po.supplier}</span>
                    <span className="mono">{money(po.total)}</span>
                    <Pill tone={po.overdue ? "bad" : po.status === "sent" ? "info" : "low"}>{po.overdue ? "Overdue" : po.status === "sent" ? `Due ${po.expected_on ?? ""}` : "Needs approval"}</Pill>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <Card title="Stock in and out, last 14 days">
          <TrendBars days={d.movement_trend} />
        </Card>
      </div>
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<DashboardView />);
