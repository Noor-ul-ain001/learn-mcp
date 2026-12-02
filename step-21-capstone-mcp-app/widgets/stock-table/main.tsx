// Stock table (show_stock). Har product: available, reserved aur on order ek stacked bar mein, reorder point ki
// lakeer ke saath; kam wale upar aur laal/peele. "All / Low" chips tool dobara chalate hain (callServerTool).
// Kam product par "Reorder" chat mein sawal bhejta hai (sendMessage): purchase request model banata hai, widget nahi.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import { label, money } from "../shared/format";
import { textOf, useToolData } from "../shared/useToolData";

type Row = { sku: string; name: string; category: string; onHand: number; reserved: number; available: number; onOrder: number; reorderPoint: number; unitCost: number; low: boolean };
type Data = { rows: Row[]; lowOnly: boolean; generatedAt: string };

function StockTable() {
  const { app, data, setData, error } = useToolData<Data>("StockTable");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Counting stock…</p>;

  async function filter(lowOnly: boolean) {
    if (!app || lowOnly === data!.lowOnly) return;
    setBusy(true);
    try {
      const r = await app.callServerTool({ name: "show_stock", arguments: { low_only: lowOnly } });
      if (r.isError) throw new Error(textOf(r));
      setData(r.structuredContent as Data);
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Could not refresh.");
    } finally {
      setBusy(false);
    }
  }
  async function reorder(r: Row) {
    if (!app) return;
    const qty = Math.max(1, r.reorderPoint * 2 - r.available - r.onOrder);
    const res = await app.sendMessage({ role: "user", content: [{ type: "text", text: `Raise a purchase request for ${qty} × ${r.name} (${r.sku}). Ask me which department and vendor.` }] }).catch(() => ({ isError: true }));
    setNote(res.isError ? "Ask in the chat: raise a purchase request for this item." : `Asked to reorder ${r.name}.`);
  }

  const rows = [...data.rows].sort((a, b) => Number(b.low) - Number(a.low) || a.name.localeCompare(b.name));
  const low = rows.filter((r) => r.low).length;
  return (
    <main className={`sl${busy ? " loading" : ""}`}>
      <header className="head">
        <div>
          <span className="eyebrow">Stock</span>
          <h1>
            {rows.length} products {low > 0 && <span className="pill bad">{low} low</span>}
          </h1>
        </div>
        <div className="row" role="group" aria-label="Filter">
          <button aria-pressed={!data.lowOnly} onClick={() => filter(false)} disabled={busy}>All</button>
          <button aria-pressed={data.lowOnly} onClick={() => filter(true)} disabled={busy}>Low only</button>
        </div>
      </header>
      <section className="panel stage stock" aria-label="Stock levels">
        <table className="tight">
          <thead>
            <tr>
              <th>Product</th>
              <th className="num">Available</th>
              <th style={{ width: "38%" }}>Available · reserved · on order</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const scale = Math.max(1, r.onHand + r.onOrder, r.reorderPoint * 1.5);
              return (
                <tr key={r.sku}>
                  <td>
                    <strong>{r.name}</strong>
                    <div className="muted small">
                      {r.sku} · {label(r.category)} · {money(r.unitCost)}
                    </div>
                  </td>
                  <td className="num">
                    <span className={r.low ? "pill bad" : "pill"}>{r.available}</span>
                  </td>
                  <td>
                    <div className="meter" style={{ position: "relative" }} aria-label={`${r.available} available, ${r.reserved} reserved, ${r.onOrder} on order, reorder at ${r.reorderPoint}`}>
                      <span style={{ width: `${(Math.max(0, r.available) / scale) * 100}%`, background: r.low ? "var(--bad)" : "var(--stock)" }} />
                      <span style={{ width: `${(r.reserved / scale) * 100}%`, background: "color-mix(in srgb, var(--install) 55%, transparent)" }} />
                      <span style={{ width: `${(r.onOrder / scale) * 100}%`, background: "color-mix(in srgb, var(--ship) 45%, transparent)" }} />
                      <i style={{ position: "absolute", left: `${(r.reorderPoint / scale) * 100}%`, top: -2, bottom: -2, width: 2, background: "var(--text)" }} />
                    </div>
                    <div className="muted small mono">
                      {r.onHand} on hand · {r.reserved} reserved · {r.onOrder} on order · reorder at {r.reorderPoint}
                    </div>
                  </td>
                  <td>{r.low && <button onClick={() => reorder(r)}>Reorder</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      {note && <p className="muted small" role="status">{note}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTable />
  </StrictMode>,
);
