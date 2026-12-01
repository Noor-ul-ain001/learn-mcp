// SalesChart: get_sales_summary ka result bar chart mein. Chart library nahi (bundle chhota rahe):
// har bar ek table row hai, is liye screen reader bhi label aur raqam parh leta hai.
// Month / product / customer buttons wahi tool widget se dobara chalate hain (callServerTool).
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { pkr, textOf, useToolData } from "../shared/useToolData";

type GroupBy = "month" | "product" | "customer";
type Row = Record<string, string | number | null>;
type Data = { groupBy: GroupBy; rows: Row[]; total: { revenue: number; orders: number } };
type Args = { group_by?: GroupBy; from?: string; to?: string; limit?: number };

const GROUPS: GroupBy[] = ["month", "product", "customer"];

function SalesChart() {
  const { app, data, setData, args, error } = useToolData<Data, Args>("SalesChart");
  const [loading, setLoading] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading sales…</p>;

  const { groupBy, rows, total } = data;
  const max = Math.max(1, ...rows.map((r) => Number(r.revenue ?? 0)));
  const range = args?.from || args?.to ? `${args?.from ?? "start"} to ${args?.to ?? "today"}` : "all time";

  async function regroup(g: GroupBy) {
    if (!app || g === groupBy) return;
    setLoading(true);
    setSwitchError(null);
    try {
      const result = await app.callServerTool({
        name: "get_sales_summary",
        arguments: { group_by: g, from: args?.from, to: args?.to, limit: args?.limit },
      });
      if (result.isError) throw new Error(textOf(result));
      setData(result.structuredContent as Data);
    } catch (e) {
      setSwitchError(e instanceof Error && e.message ? e.message : "Could not load that view.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main>
      <div className="row">
        <div>
          <h1>Sales by {groupBy}</h1>
          <p className="sub">
            {range} · {pkr(total.revenue)} across {total.orders} orders
          </p>
        </div>
        <span className="spacer" />
        <div className="row" role="group" aria-label="Group sales by">
          {GROUPS.map((g) => (
            <button key={g} aria-pressed={g === groupBy} disabled={loading} onClick={() => regroup(g)}>
              {g}
            </button>
          ))}
        </div>
      </div>
      {switchError && <p className="error" role="alert">{switchError}</p>}
      {rows.length === 0 ? (
        <p className="muted">No sales in this period.</p>
      ) : (
        <table aria-label={`Revenue by ${groupBy}`} style={{ opacity: loading ? 0.5 : 1 }}>
          <tbody>
            {rows.map((r) => {
              const revenue = Number(r.revenue ?? 0);
              const label = String(r[groupBy] ?? "—");
              return (
                <tr key={label}>
                  <th scope="row" style={{ width: "30%", fontWeight: 400, color: "var(--text)", fontSize: "inherit" }}>
                    {label}
                  </th>
                  <td style={{ width: "50%" }} aria-hidden="true">
                    <div style={{ height: 14, width: `${(revenue / max) * 100}%`, minWidth: 2, background: "var(--bar)", borderRadius: 3 }} />
                  </td>
                  <td className="num">
                    {pkr(revenue)}
                    <div className="muted" style={{ fontSize: 11 }}>
                      {r.orders} orders · {r.units} units
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
