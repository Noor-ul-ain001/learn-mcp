import { useState } from "react";
import { createRoot } from "react-dom/client";
import { SALES_GROUPS, salesSummarySchema, type SalesGroup, type SalesSummary } from "../src/widgets/contracts";
import { BarList, ColumnChart, DataTable, groupColumns } from "./lib";
import { Frame, StatusView } from "./shared/ui";
import { count, money, parseResult, useToolResult } from "./shared/use-tool-result";

// The SalesChart widget, shown with get_sales_summary results: columns by
// month, bars for products and customers. The tabs switch the grouping by
// calling get_sales_summary again through the host, for the same date range.
// Step 19: the chart, bars and table come from the widget library (widgets/lib/).

type Args = { group_by?: SalesGroup; from?: string; to?: string; limit?: number };
const TAB_LABELS: Record<SalesGroup, string> = { month: "By month", product: "By product", customer: "By customer" };

function SalesChart() {
  const { app, state, setState, connectionError } = useToolResult<SalesSummary, Args>("SalesChart", salesSummarySchema);
  const [switching, setSwitching] = useState<SalesGroup | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [asTable, setAsTable] = useState(false);

  if (state.status !== "ready") return <Frame title="Sales"><StatusView state={state} connectionError={connectionError} waiting="Loading sales…" /></Frame>;
  const data = state.data;

  async function regroup(group_by: SalesGroup) {
    if (!app || group_by === data.group_by) return;
    setSwitching(group_by);
    setSwitchError(null);
    try {
      const args: Args = { group_by, ...(data.from ? { from: data.from } : {}), ...(data.to ? { to: data.to } : {}) };
      const next = parseResult(salesSummarySchema, await app.callServerTool({ name: "get_sales_summary", arguments: args }));
      if (next.status === "ready") setState(next);
      else if (next.status === "error") setSwitchError(next.message);
    } catch {
      setSwitchError("That view couldn't be loaded. Try again, or ask the assistant.");
    } finally {
      setSwitching(null);
    }
  }

  const range = data.from || data.to ? `${data.from ?? "the start"} to ${data.to ?? "today"}` : "All time";
  const shown = data.groups.length < data.groups_in_range ? ` · top ${data.groups.length} of ${data.groups_in_range}` : "";

  return (
    <Frame title="Sales" subtitle={`${range}${shown}`}>
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
        <div className="tabs" role="group" aria-label="Group sales by">
          {SALES_GROUPS.map((g) => (
            <button key={g} aria-pressed={g === data.group_by} disabled={!app || switching !== null} onClick={() => regroup(g)}>
              {switching === g ? "Loading…" : TAB_LABELS[g]}
            </button>
          ))}
        </div>
        <button className="link" onClick={() => setAsTable(!asTable)}>{asTable ? "Show chart" : "Show as table"}</button>
      </div>
      {data.groups.length === 0 ? (
        <p className="notice">No sales in this range.</p>
      ) : asTable ? (
        <DataTable rows={data.groups} rowKey={(g) => g.label} columns={groupColumns(data.group_by)} />
      ) : data.group_by === "month" ? (
        <ColumnChart groups={data.groups} />
      ) : (
        <BarList groups={data.groups} label={`Revenue by ${data.group_by}`} />
      )}
      <p className="muted" style={{ marginTop: 8 }}>
        Total: {count(data.totals.orders)} orders · {count(data.totals.units)} units · revenue {money(data.totals.revenue)}
      </p>
      {switchError ? <p className="notice error" role="alert">{switchError}</p> : null}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
