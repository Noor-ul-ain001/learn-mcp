// TaskStatus (step 14): sales report job ki progress, phir report. generate_sales_report, start_sales_report aur
// get_report_status ka result yahan dikhta hai. Report abhi chal rahi ho to widget har 3 second get_report_status
// dobara chalata hai (callServerTool -> host -> hamara server; company har call par token se), aur jab report ban
// jaye ya ruk jaye to polling band. Sirf standard MCP Apps APIs: Claude aur ChatGPT dono mein chalta hai.
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { pkr, textOf, useToolData } from "../shared/useToolData";

type Summary = {
  from?: string;
  to?: string;
  orders: number;
  revenue: number;
  months: { month: string; revenue: number; orders: number }[];
  topProducts: { product: string; revenue: number; quantity: number }[];
  topCustomers: { customer: string; revenue: number; orders: number }[];
};
type Report = {
  reportId: string;
  from: string;
  to: string;
  status: "running" | "awaiting_confirmation" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled";
  step: string;
  reason: string | null;
  confirmMessage: string | null;
  summary: Summary | null;
};

const LABEL: Record<Report["status"], string> = {
  running: "Running",
  awaiting_confirmation: "Needs your confirmation",
  awaiting_approval: "Built · waiting for admin approval",
  published: "Published",
  refused: "Stopped",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};
const STILL_GOING = new Set<Report["status"]>(["running", "awaiting_confirmation"]);
const POLL_MS = 3000;

function TaskStatus() {
  const { app, data, setData, error } = useToolData<Report>("TaskStatus");
  const [pollError, setPollError] = useState<string | null>(null);

  // Report chal rahi ho to poll karo; ban jaye ya ruk jaye to band.
  useEffect(() => {
    if (!app || !data || !STILL_GOING.has(data.status)) return;
    const timer = setTimeout(async () => {
      try {
        const result = await app.callServerTool({ name: "get_report_status", arguments: { report_id: data.reportId } });
        if (result.isError) throw new Error(textOf(result));
        setPollError(null);
        setData(result.structuredContent as Report);
      } catch (e) {
        setPollError(e instanceof Error && e.message ? e.message : "Could not refresh the report.");
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, data, setData]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading report…</p>;

  const s = data.summary;
  const max = Math.max(1, ...(s?.months ?? []).map((m) => m.revenue));
  return (
    <main>
      <h1>Sales report</h1>
      <p className="sub">
        {data.from} to {data.to} · <strong>{LABEL[data.status]}</strong>
      </p>
      {STILL_GOING.has(data.status) && (
        <p aria-live="polite">
          <span className="spinner" aria-hidden="true" /> {data.status === "awaiting_confirmation" ? data.confirmMessage : data.step}
        </p>
      )}
      {data.reason && <p className={data.status === "awaiting_approval" || data.status === "published" ? "muted" : "error"}>{data.reason}</p>}
      {pollError && <p className="error" role="alert">{pollError}</p>}
      {s && (
        <>
          <p>
            <strong>{pkr(s.revenue)}</strong> across {s.orders} orders
          </p>
          <table aria-label="Revenue by month">
            <tbody>
              {s.months.map((m) => (
                <tr key={m.month}>
                  <th scope="row" style={{ width: "20%", fontWeight: 400, color: "var(--text)", fontSize: "inherit" }}>
                    {m.month}
                  </th>
                  <td style={{ width: "55%" }} aria-hidden="true">
                    <div style={{ height: 12, width: `${(m.revenue / max) * 100}%`, minWidth: 2, background: "var(--bar)", borderRadius: 3 }} />
                  </td>
                  <td className="num">{pkr(m.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row" style={{ alignItems: "flex-start", gap: 24 }}>
            <section>
              <h2>Top products</h2>
              <ol>
                {s.topProducts.map((p) => (
                  <li key={p.product}>
                    {p.product} · {pkr(p.revenue)}
                  </li>
                ))}
              </ol>
            </section>
            <section>
              <h2>Top customers</h2>
              <ol>
                {s.topCustomers.map((c) => (
                  <li key={c.customer}>
                    {c.customer} · {pkr(c.revenue)}
                  </li>
                ))}
              </ol>
            </section>
          </div>
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
