import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { reportProgressSchema, reportStartedSchema, type ReportProgress } from "../src/widgets/contracts";
import { Frame, StatusView } from "./shared/ui";
import { count, money, parseResult, useToolResult } from "./shared/use-tool-result";

// The TaskStatus widget (step 14), shown with generate_sales_report. It gets
// the report id from the tool result, then asks get_report_status (through the
// host, with the user's own token) every few seconds until the report is
// finished: a step list while it runs, then the report. It works the same
// whether the client follows the run as an MCP task or not.

const STEPS = [
  { stage: "needs_confirmation", label: "Confirm size" },
  { stage: "reading", label: "Read orders" },
  { stage: "computing", label: "Compute totals" },
  { stage: "waiting_for_approval", label: "Saved, awaiting approval" },
  { stage: "published", label: "Published" },
] as const;
const POLL_MS = 3000;

function Steps({ report }: { report: ReportProgress }) {
  const steps = STEPS.filter((s) => s.stage !== "needs_confirmation" || report.to_year > report.year);
  const at = steps.findIndex((s) => s.stage === report.stage);
  return (
    <ol className="steps" aria-label="Report progress">
      {steps.map((s, i) => {
        const state = report.stage === "published" || (at >= 0 && i < at) ? "done" : i === at ? "now" : "todo";
        return (
          <li key={s.stage} className={`step ${state}`} aria-current={state === "now" ? "step" : undefined}>
            <span aria-hidden="true">{state === "done" ? "✓" : state === "now" ? "●" : "○"}</span> {s.label}
          </li>
        );
      })}
    </ol>
  );
}

function Report({ report }: { report: ReportProgress }) {
  const s = report.summary!;
  const max = Math.max(1, ...s.by_month.map((m) => m.revenue));
  return (
    <>
      <p>
        <strong>{money(s.revenue)}</strong> revenue from {count(s.orders)} orders.
      </p>
      <ul className="bars" aria-label="Revenue by month">
        {s.by_month
          .filter((m) => m.orders > 0)
          .map((m) => (
            <li key={m.month}>
              <span className="bar-label">{m.month}</span>
              <span className="bar-track" aria-hidden="true">
                <span className="bar-fill" style={{ width: `${(m.revenue / max) * 100}%` }} />
              </span>
              <span className="num">{money(m.revenue)}</span>
            </li>
          ))}
      </ul>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Top products</th><th className="num">Units</th><th className="num">Revenue</th></tr></thead>
          <tbody>
            {s.top_products.slice(0, 5).map((p) => (
              <tr key={p.name}><td>{p.name}</td><td className="num">{count(p.quantity)}</td><td className="num">{money(p.revenue)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function TaskStatus() {
  const { app, state, connectionError } = useToolResult("TaskStatus", reportStartedSchema);
  const [report, setReport] = useState<ReportProgress | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportId = state.status === "ready" ? state.data.report_id : null;

  useEffect(() => {
    if (!app || !reportId) return;
    let stopped = false;
    async function poll() {
      try {
        const next = parseResult(reportProgressSchema, await app!.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } }));
        if (stopped) return;
        if (next.status === "ready") {
          setReport(next.data);
          setPollError(null);
          // Stop when it ends, or when it is saved and only an admin's approval is left.
          if (next.data.finished || next.data.stage === "waiting_for_approval") return;
        } else if (next.status === "error") setPollError(next.message);
      } catch {
        if (!stopped) setPollError("Progress couldn't be loaded just now; trying again.");
      }
      if (!stopped) timer.current = setTimeout(poll, POLL_MS);
    }
    void poll();
    return () => {
      stopped = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [app, reportId]);

  if (state.status !== "ready") return <Frame title="Sales report"><StatusView state={state} connectionError={connectionError} waiting="Starting the report…" /></Frame>;
  const years = state.data.to_year > state.data.year ? `${state.data.year}–${state.data.to_year}` : `${state.data.year}`;
  return (
    <Frame title={`Sales report ${years}`} subtitle={report?.progress ?? "Starting…"}>
      {report ? <Steps report={report} /> : <p className="notice" aria-live="polite">Starting…</p>}
      {report?.stage === "needs_confirmation" ? <p className="notice">Waiting for your confirmation in the chat.</p> : null}
      {report && ["refused", "expired", "failed", "cancelled"].includes(report.stage) ? <p className="notice error" role="alert">{report.reason}</p> : null}
      {report?.summary ? <Report report={report} /> : null}
      {pollError ? <p className="notice error" role="alert">{pollError}</p> : null}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
