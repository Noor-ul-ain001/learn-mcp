import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { poCardSchema, reorderFormSchema, type PoCard, type ReorderForm } from "../src/widgets/contracts";
import { DataTable } from "./lib";
import { Frame, StatusView } from "./shared/ui";
import { count, money, parseResult, useToolResult } from "./shared/use-tool-result";

// The reorder form, shown with open_reorder_form. The user picks a supplier,
// checks the suggested quantities and presses Raise purchase order, which
// calls create_purchase_order through the host (same token, same company).
// One request id per form, so a double press raises one order. Prices shown
// are today's; the server prices the order itself, never from this form.

function ReorderFormView() {
  const { app, state, connectionError } = useToolResult<ReorderForm>("Reorder form", reorderFormSchema);
  const [supplier, setSupplier] = useState<string | null>(null);
  const [qty, setQty] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [raised, setRaised] = useState<PoCard | null>(null);
  const requestId = useMemo(() => crypto.randomUUID(), [supplier]);

  useEffect(() => {
    if (state.status !== "ready") return;
    setSupplier(state.data.selected_supplier ?? state.data.suppliers[0]?.name ?? null);
    setQty(Object.fromEntries(state.data.suppliers.flatMap((s) => s.lines.map((l) => [l.sku, l.suggested_qty]))));
  }, [state]);

  if (state.status !== "ready") return <Frame eyebrow="Purchasing" title="Reorder"><StatusView state={state} connectionError={connectionError} waiting="Finding what needs reordering…" /></Frame>;
  const data = state.data;
  if (data.suppliers.length === 0)
    return <Frame eyebrow="Purchasing" title="Reorder"><p className="notice success">Nothing needs reordering: every product is above its reorder point, counting what is already on order.</p></Frame>;

  const current = data.suppliers.find((s) => s.name === supplier) ?? data.suppliers[0]!;
  const lines = current.lines.map((l) => ({ ...l, qty: qty[l.sku] ?? 0 }));
  const chosen = lines.filter((l) => l.qty > 0);
  const total = chosen.reduce((n, l) => n + l.qty * l.unit_cost, 0);

  if (raised)
    return (
      <Frame eyebrow="Purchasing" title={`${raised.po_number} raised`} subtitle={`${raised.supplier.name} · ${money(raised.total, raised.currency)}`}>
        <p className="notice success" role="status">{raised.next_step}</p>
      </Frame>
    );

  async function raise() {
    if (!app || chosen.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = parseResult(
        poCardSchema,
        await app.callServerTool({
          name: "create_purchase_order",
          arguments: { supplier: current.name, lines: chosen.map((l) => ({ product: l.sku, quantity: l.qty })), request_id: requestId },
        }),
      );
      if (result.status === "ready") {
        setRaised(result.data);
        void app.updateModelContext?.({ content: [{ type: "text", text: `The user raised ${result.data.po_number} to ${result.data.supplier.name} from the reorder form; it waits for a manager's approval.` }] })?.catch(() => {});
      } else if (result.status === "error") setError(result.message);
    } catch {
      setError("The order could not be raised. Nothing was created. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Frame
      eyebrow="Purchasing"
      title="Reorder"
      subtitle={`${current.name} · delivers in about ${current.lead_time_days} day(s)`}
      aside={
        data.suppliers.length > 1 ? (
          <div className="tabs" role="group" aria-label="Supplier">
            {data.suppliers.map((s) => (
              <button key={s.name} type="button" aria-pressed={s.name === current.name} onClick={() => setSupplier(s.name)}>
                {s.name}<span className="count">{s.lines.length}</span>
              </button>
            ))}
          </div>
        ) : undefined
      }
    >
      {error ? <p className="notice error" role="alert">{error}</p> : null}
      <DataTable
        rows={lines}
        rowKey={(l) => l.sku}
        columns={[
          { header: "Product", cell: (l) => <>{l.name}<small>{l.sku}</small></>, className: "name-cell" },
          { header: "On hand", cell: (l) => count(l.on_hand), numeric: true },
          { header: "Reorder at", cell: (l) => count(l.reorder_point), numeric: true },
          { header: "On order", cell: (l) => (l.on_order ? count(l.on_order) : "–"), numeric: true },
          {
            header: "Order",
            cell: (l) => (
              <label>
                <span className="sr-only">Quantity of {l.name}</span>
                <input
                  type="number"
                  min={0}
                  max={100000}
                  step={1}
                  value={l.qty}
                  onChange={(e) => setQty({ ...qty, [l.sku]: Math.max(0, Math.min(100000, Math.floor(Number(e.target.value) || 0))) })}
                />
              </label>
            ),
          },
          { header: "Line total", cell: (l) => money(l.qty * l.unit_cost), numeric: true },
        ]}
        footer={
          <tr className="total-row">
            <td colSpan={5}>Estimated total ({chosen.length} line(s), at today's costs)</td>
            <td className="num">{money(total, data.currency)}</td>
          </tr>
        }
      />
      <div className="row footer">
        <span className="muted">A manager approves it before it is sent.</span>
        <button type="button" className="primary" disabled={busy || chosen.length === 0 || !app} onClick={() => void raise()}>
          {busy ? "Raising…" : "Raise purchase order"}
        </button>
      </div>
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderFormView />);
