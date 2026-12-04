// Purchase request card (raise/show/decide/submit). Upar request aur total, beech mein approval chain ek stepper ki
// tarah (har step ka role, faisla aur kis ne), neeche department ka budget (pehle se kharch + yeh request) aur PO.
// Approve/Reject buttons sirf tab jab waiting step viewer ke role ka ho aur woh requester na ho; server phir bhi khud
// check karta hai (widget par bharosa nahi). Faisle ke baad card "Refresh" se taaza hota hai.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { ErrorState, Icon, Loading } from "../shared/icons";
import "../shared/supply.css";
import { money, pkTime } from "../shared/format";
import { textOf, useToolData } from "../shared/useToolData";

type Step = { step: number; role: string; status: string; decidedBy: string | null; decidedAt: string | null; comment: string | null; reminded: boolean };
type Data = {
  requestId: string;
  requestNo: string;
  status: string;
  reason: string | null;
  department: string;
  vendor: string;
  note: string | null;
  neededBy: string | null;
  createdAt: string;
  total: number;
  lines: { product: string; sku: string; quantity: number; unitCost: number; amount: number }[];
  approvals: Step[];
  po: { poNo: string; status: string; orderedAt: string } | null;
  budget: { department: string; budget: number; spent: number; remaining: number } | null;
  viewer?: { role: string; isRequester: boolean };
};

const STATUS_PILL: Record<string, string> = { pending: "info", approved: "good", rejected: "bad", expired: "warn", refused: "bad" };
const STEP_ICON: Record<string, string> = { approved: "✓", rejected: "✕", expired: "⌛", waiting: "…", queued: "○" };

function ApprovalCard() {
  const { app, data, setData, error } = useToolData<Data>("ApprovalCard");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Loading the request…" />;
  const d = data;

  async function call(name: string, args: Record<string, unknown>, done: string) {
    if (!app) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await app.callServerTool({ name, arguments: args });
      if (r.isError) throw new Error(textOf(r));
      if (r.structuredContent) setData(r.structuredContent as Data);
      setNote(done);
    } catch (e) {
      setNote(e instanceof Error && e.message ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  }

  const waiting = d.approvals.find((a) => a.status === "waiting");
  const canDecide = d.status === "pending" && waiting && d.viewer && d.viewer.role === waiting.role && !d.viewer.isRequester;
  const b = d.budget;
  const committed = b ? b.spent + (d.po ? 0 : d.status === "pending" ? d.total : 0) : 0;
  const over = b ? committed > b.budget : false;

  return (
    <main className={`sl${busy ? " loading" : ""}`}>
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--buy)" }}><Icon.doc size={16} /></span>
          <div>
            <span className="eyebrow">
              Purchase request · {d.department} · {pkTime(d.createdAt)}
            </span>
            <h1>
              {d.requestNo} <span className={`pill ${STATUS_PILL[d.status] ?? ""}`}>{d.status}</span>
            </h1>
            <div className="muted small">
              from <strong>{d.vendor}</strong>
              {d.neededBy && ` · needed by ${d.neededBy}`}
            </div>
          </div>
        </div>
        <div style={{ textAlign: "right" }}>
          <span className="eyebrow">Total</span>
          <div className="big">{money(d.total)}</div>
        </div>
      </header>
      {d.reason && <p className={d.status === "refused" || d.status === "rejected" ? "error small" : "muted small"}>{d.reason}</p>}

      <section className="panel stage buy" aria-label="Approval chain">
        <h2>Approval chain</h2>
        <ol className="chain">
          <li className="link done">
            <span className="dot">✓</span>
            <span>
              <strong>Raised</strong>
              <span className="muted small"> {pkTime(d.createdAt)}</span>
            </span>
          </li>
          {d.approvals.map((a) => (
            <li key={a.step} className={`link ${a.status}`}>
              <span className="dot" aria-hidden="true">{STEP_ICON[a.status] ?? "○"}</span>
              <span>
                <strong>{a.role === "finance" ? "Finance" : "Manager"}</strong> <span className="small">{a.status}</span>
                {a.reminded && a.status === "waiting" && <span className="pill warn">reminder sent</span>}
                {a.decidedAt && <span className="muted small"> · {pkTime(a.decidedAt)}</span>}
                {a.comment && <div className="muted small">“{a.comment}”</div>}
              </span>
            </li>
          ))}
          <li className={`link ${d.po ? "done" : "queued"}`}>
            <span className="dot">{d.po ? "✓" : "○"}</span>
            <span>
              <strong>Purchase order</strong> {d.po ? <span className="small">{d.po.poNo} · {d.po.status}</span> : <span className="muted small">after approval</span>}
            </span>
          </li>
        </ol>
      </section>

      <div className="split">
        <section className="panel" aria-label="Lines">
          <h2>{d.lines.length} line{d.lines.length === 1 ? "" : "s"}</h2>
          <table className="tight">
            <tbody>
              {d.lines.map((l) => (
                <tr key={l.sku}>
                  <td>
                    {l.quantity} × {l.product}
                  </td>
                  <td className="num">{money(l.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        {b && (
          <section className="panel" aria-label="Budget">
            <h2>{b.department} budget this month</h2>
            <div className="meter" aria-label={`${b.spent} spent, this request ${d.total}, budget ${b.budget}`}>
              <span style={{ width: `${Math.min(100, (b.spent / Math.max(1, b.budget)) * 100)}%`, background: "var(--buy)" }} />
              {!d.po && d.status === "pending" && (
                <span style={{ width: `${Math.min(100, (d.total / Math.max(1, b.budget)) * 100)}%`, background: over ? "var(--bad)" : "color-mix(in srgb, var(--buy) 45%, transparent)" }} />
              )}
            </div>
            <div className="small mono" style={{ marginTop: 6 }}>
              {money(b.spent)} spent of {money(b.budget)} · {money(b.remaining)} left
            </div>
            {over && <div className="error small">This request would go over budget; it will be refused when ordered.</div>}
          </section>
        )}
      </div>

      {d.note && (
        <p className="muted small">
          Note from requester: <q>{d.note}</q>
        </p>
      )}

      <div className="actions">
        {canDecide && (
          <>
            <button className="good-btn" disabled={busy} onClick={() => call("decide_purchase_request", { request_no: d.requestNo, decision: "approve" }, "Approved. Refresh in a few seconds for the next step.")}>
              Approve as {waiting!.role}
            </button>
            <button className="bad-btn" disabled={busy} onClick={() => call("decide_purchase_request", { request_no: d.requestNo, decision: "reject" }, "Rejected.")}>
              Reject
            </button>
          </>
        )}
        <button disabled={busy} onClick={() => call("show_purchase_request", { request_no: d.requestNo }, "Up to date.")}>
          Refresh
        </button>
        {d.po && (
          <button disabled={busy} onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: `Track the shipment for ${d.po!.poNo}.` }] })}>
            Track {d.po.poNo}
          </button>
        )}
      </div>
      <p className="status-line muted" role="status">{note}</p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ApprovalCard />
  </StrictMode>,
);
