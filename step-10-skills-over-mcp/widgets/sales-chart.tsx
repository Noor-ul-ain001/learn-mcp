import { useState } from "react";
import { createRoot } from "react-dom/client";
import { SALES_GROUPS, salesSummarySchema, type SalesGroup, type SalesSummary } from "../src/widgets/contracts";
import { Frame, StatusView } from "./shared/ui";
import { count, money, parseResult, useToolResult } from "./shared/use-tool-result";

// The SalesChart widget, shown with get_sales_summary results: columns by
// month, bars for products and customers. The tabs switch the grouping by
// calling get_sales_summary again through the host, for the same date range.
// Plain SVG, no chart library: smaller bundle, nothing to load from a CDN.

type Args = { group_by?: SalesGroup; from?: string; to?: string; limit?: number };
const TAB_LABELS: Record<SalesGroup, string> = { month: "By month", product: "By product", customer: "By customer" };

/** "2026-03" → "Mar 26": short, and still clear when the range crosses a year. */
function monthLabel(label: string): string {
  const [year, month] = label.split("-");
  const name = new Date(Date.UTC(Number(year), Number(month) - 1, 1)).toLocaleString(undefined, { month: "short", timeZone: "UTC" });
  return `${name} ${year?.slice(2) ?? ""}`;
}

function Columns({ data }: { data: SalesSummary }) {
  const max = Math.max(1, ...data.groups.map((g) => g.revenue));
  const width = 640, height = 220, pad = 28;
  const slot = (width - pad) / Math.max(1, data.groups.length);
  return (
    <svg viewBox={`0 0 ${width} ${height + 24}`} role="img" aria-label={`Revenue by month, ${data.groups.length} months`} className="chart">
      {data.groups.map((g, i) => {
        const h = (g.revenue / max) * (height - pad);
        const x = pad + i * slot + slot * 0.15;
        return (
          <g key={g.label}>
            <rect x={x} y={height - h} width={slot * 0.7} height={h} rx={3} className="bar">
              <title>{`${g.label}: ${money(g.revenue)} from ${count(g.orders)} orders`}</title>
            </rect>
            {data.groups.length <= 18 || i % 2 === 0 ? (
              <text x={x + slot * 0.35} y={height + 16} textAnchor="middle" className="axis">
                {monthLabel(g.label)}
              </text>
            ) : null}
          </g>
        );
      })}
      <line x1={pad} x2={width} y1={height} y2={height} className="baseline" />
    </svg>
  );
}

function Bars({ data }: { data: SalesSummary }) {
  const max = Math.max(1, ...data.groups.map((g) => g.revenue));
  return (
    <ul className="bars" aria-label={`Revenue by ${data.group_by}`}>
      {data.groups.map((g) => (
        <li key={g.label}>
          <span className="bar-label" title={g.label}>{g.label}</span>
          <span className="bar-track" aria-hidden="true">
            <span className="bar-fill" style={{ width: `${(g.revenue / max) * 100}%` }} />
          </span>
          <span className="num">{money(g.revenue)}</span>
        </li>
      ))}
    </ul>
  );
}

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
        <div className="table-wrap">
          <table>
            <thead><tr><th>{data.group_by}</th><th className="num">Orders</th><th className="num">Units</th><th className="num">Revenue</th></tr></thead>
            <tbody>
              {data.groups.map((g) => (
                <tr key={g.label}><td>{g.label}</td><td className="num">{count(g.orders)}</td><td className="num">{count(g.units)}</td><td className="num">{money(g.revenue)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : data.group_by === "month" ? (
        <Columns data={data} />
      ) : (
        <Bars data={data} />
      )}
      <p className="muted" style={{ marginTop: 8 }}>
        Total: {count(data.totals.orders)} orders · {count(data.totals.units)} units · revenue {money(data.totals.revenue)}
      </p>
      {switchError ? <p className="notice error" role="alert">{switchError}</p> : null}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
