import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { poCardSchema, type PoCard } from "../src/widgets/contracts";
import { DataTable, Pill } from "./lib";
import { Frame, StatusView } from "./shared/ui";
import { count, money, parseResult, useToolResult } from "./shared/use-tool-result";

// The purchase-order card, shown with get_purchase_order, create_purchase_order,
// receive_delivery and submit_po_draft. It shows where the order is (raised,
// approved and sent, received) and offers the next action. Approving spends
// money, so the button only asks in the chat: the model calls
// decide_purchase_order, and the server asks the manager to type the order
// number (elicitation) before anything happens. Receiving calls the tool
// directly; it is idempotent.

const STATUS: Record<PoCard["status"], { label: string; tone: "ok" | "low" | "bad" | "info" | "neutral" }> = {
  pending_approval: { label: "Waiting for approval", tone: "low" },
  sent: { label: "Sent", tone: "info" },
  received: { label: "Received", tone: "ok" },
  rejected: { label: "Rejected", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
};

function Progress({ po }: { po: PoCard }) {
  const stopped = ["rejected", "cancelled", "expired"].includes(po.status);
  const at = po.status === "pending_approval" ? 0 : po.status === "sent" ? 1 : po.status === "received" ? 2 : po.sent_at ? 1 : 0;
  const steps = ["Raised", "Approved and sent", "Received"];
  return (
    <ol className="steps" aria-label="Progress">
      {steps.map((s, i) => (
        <li key={s} className={stopped && i === at ? "stopped" : i < at || po.status === "received" ? "done" : i === at ? "now" : ""}>
          {stopped && i === at ? STATUS[po.status].label : s}
        </li>
      ))}
    </ol>
  );
}

function PoCardView() {
  const { app, state, connectionError } = useToolResult<PoCard>("Purchase order", poCardSchema);
  const [po, setPo] = useState<PoCard | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.status === "ready") setPo(state.data);
  }, [state]);

  if (!po) return <Frame eyebrow="Purchase order" title="Purchase order"><StatusView state={state} connectionError={connectionError} waiting="Reading the purchase order…" /></Frame>;

  const ask = (text: string) => void app?.sendMessage({ role: "user", content: [{ type: "text", text }] }).catch(() => {});

  async function call(name: string, args: Record<string, unknown>) {
    if (!app) return;
    setBusy(true);
    setError(null);
    try {
      const result = parseResult(poCardSchema, await app.callServerTool({ name, arguments: args }));
      if (result.status === "ready") setPo(result.data);
      else if (result.status === "error") setError(result.message);
    } catch {
      setError("That didn't go through. Nothing changed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const status = STATUS[po.status];
  return (
    <Frame
      eyebrow="Purchase order"
      title={`${po.po_number} · ${po.supplier.name}`}
      subtitle={`${money(po.total, po.currency)} · ${po.lines.length} line(s)`}
      aside={<Pill tone={po.overdue ? "bad" : status.tone}>{po.overdue ? "Overdue" : status.label}</Pill>}
    >
      <Progress po={po} />
      {error ? <p className="notice error" role="alert">{error}</p> : null}
      <dl className="facts">
        <div><dt>Raised</dt><dd>{po.created_at.slice(0, 10)}</dd></div>
        <div><dt>Expected</dt><dd>{po.expected_on ?? `about ${po.supplier.lead_time_days} day(s) after approval`}</dd></div>
        <div><dt>Received</dt><dd>{po.received_at ? po.received_at.slice(0, 10) : "–"}</dd></div>
        <div><dt>Reminders</dt><dd>{po.reminders}</dd></div>
      </dl>
      <DataTable
        rows={po.lines}
        rowKey={(l) => String(l.line_no)}
        columns={[
          { header: "Product", cell: (l) => <>{l.name}<small>{l.sku}</small></>, className: "name-cell" },
          { header: "Qty", cell: (l) => count(l.quantity), numeric: true },
          { header: "Unit cost", cell: (l) => money(l.unit_cost), numeric: true },
          { header: "Line total", cell: (l) => money(l.line_total), numeric: true },
          { header: "Received", cell: (l) => (l.received === null ? "–" : count(l.received)), numeric: true },
        ]}
        footer={
          <tr className="total-row">
            <td colSpan={3}>Total</td>
            <td className="num">{money(po.total, po.currency)}</td>
            <td />
          </tr>
        }
      />
      {po.note ? <p className="muted">Note: {po.note}</p> : null}
      {po.reason ? <p className={`notice ${po.status === "sent" ? "warn" : ""}`}>{po.reason}</p> : null}
      <div className="row footer">
        <span className="muted" aria-live="polite">{po.next_step}</span>
        <div className="row">
          {po.can_decide ? (
            <>
              <button type="button" disabled={busy} onClick={() => ask(`Reject ${po.po_number}.`)}>Reject</button>
              <button type="button" className="primary" disabled={busy} onClick={() => ask(`Approve ${po.po_number}.`)}>Approve…</button>
            </>
          ) : null}
          {po.can_receive ? (
            <button type="button" className="primary" disabled={busy || !app} onClick={() => void call("receive_delivery", { po_number: po.po_number })}>
              {busy ? "Recording…" : "Received in full"}
            </button>
          ) : null}
        </div>
      </div>
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<PoCardView />);
