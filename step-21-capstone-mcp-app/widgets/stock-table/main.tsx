// Stock table (show_stock). Har product: available, reserved aur on order ek stacked bar mein, reorder point ki
// lakeer ke saath; kam wale upar aur laal/peele. "All / Low" chips tool dobara chalate hain (callServerTool).
// Kam product par "Reorder" chat mein sawal bhejta hai (sendMessage): purchase request model banata hai, widget nahi.
// Forecast: har product ke kitne din bache (RunwayPill), aur "Count" stock ginti ka sawal chat mein (adjust_stock
// confirmation maangta hai, is liye widget khud nahi likhta). adjust_stock ke baad badli hui row chamakti hai (highlight).
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./stock.css";
import { label, money } from "../shared/format";
import { textOf, useToolData } from "../shared/useToolData";
import { Empty, ErrorState, Icon, Loading, RunwayPill, type Runway } from "../shared/icons";

type Row = {
  sku: string;
  name: string;
  category: string;
  onHand: number;
  reserved: number;
  available: number;
  onOrder: number;
  reorderPoint: number;
  unitCost: number;
  low: boolean;
  dailyUsage: number;
  daysOfCover: number | null;
  stockoutDate: string | null;
  leadTimeDays: number | null;
  runway: Runway;
};
type Adjustment = { sku: string; product: string; kind: "count" | "write_off"; before: number; after: number; delta: number };
type Data = { rows: Row[]; lowOnly: boolean; generatedAt: string; highlight?: string; adjustment?: Adjustment };

const RANK: Record<Runway, number> = { critical: 0, soon: 1, ok: 2, idle: 3 };

function StockTable() {
  const { app, data, setData, error } = useToolData<Data>("StockTable");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Counting stock…" />;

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
    const target = Math.max(r.reorderPoint * 2, Math.ceil(r.dailyUsage * ((r.leadTimeDays ?? 7) + 30)));
    const qty = Math.max(1, target - r.available - r.onOrder);
    const res = await app.sendMessage({ role: "user", content: [{ type: "text", text: `Raise a purchase request for ${qty} × ${r.name} (${r.sku}). Ask me which department and vendor.` }] }).catch(() => ({ isError: true }));
    setNote(res.isError ? "Ask in the chat: raise a purchase request for this item." : `Asked to reorder ${r.name}.`);
  }

  const ask = (text: string) => app?.sendMessage({ role: "user", content: [{ type: "text", text }] });
  // Kam wale upar, phir jo sab se pehle khatam honge (forecast), phir naam.
  const rows = [...data.rows].sort((a, b) => Number(b.low) - Number(a.low) || RANK[a.runway] - RANK[b.runway] || (a.daysOfCover ?? 1e9) - (b.daysOfCover ?? 1e9) || a.name.localeCompare(b.name));
  const low = rows.filter((r) => r.low).length;
  const critical = rows.filter((r) => r.runway === "critical").length;
  const value = rows.reduce((s, r) => s + Math.max(0, r.onHand) * r.unitCost, 0);
  return (
    <main className={`sl${busy ? " loading" : ""}`}>
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--stock)" }}><Icon.box size={16} /></span>
          <div>
            <span className="eyebrow">Stock · {money(value)} on hand</span>
            <h1>
              {rows.length} products {low > 0 && <span className="pill bad">{low} low</span>}
              {critical > 0 && <span className="pill warn" title="Will run out before the vendor can deliver at the current rate of use.">{critical} critical</span>}
            </h1>
          </div>
        </div>
        <div className="row" role="group" aria-label="Filter">
          <button aria-pressed={!data.lowOnly} onClick={() => filter(false)} disabled={busy}>All</button>
          <button aria-pressed={data.lowOnly} onClick={() => filter(true)} disabled={busy}>Low only</button>
          <button onClick={() => ask("I want to record a stock count. Ask me which product and how many we counted.")} disabled={busy} title="Record a cycle count or write-off (managers)">
            <Icon.clipboard size={14} /> Count
          </button>
          {(low > 0 || critical > 0) && (
            <button className="primary" onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: "What should we reorder? Plan it by vendor." }] })}>
              Plan reorders
            </button>
          )}
        </div>
      </header>
      {data.adjustment && (
        <p className="pill good" role="status" style={{ justifySelf: "start" }}>
          ✓ {data.adjustment.kind === "count" ? "Counted" : "Wrote off"} {data.adjustment.product}: {data.adjustment.before} → {data.adjustment.after}
        </p>
      )}
      {rows.length === 0 && <Empty icon={<Icon.box />} title={data.lowOnly ? "Nothing is running low" : "No products yet"} hint={data.lowOnly ? "Every product is above its reorder point." : "Add your catalog to start tracking stock."} />}
      <section className="panel stage stock" aria-label="Stock levels" hidden={rows.length === 0}>
        <table className="tight grid">
          <thead>
            <tr>
              <th>Product</th>
              <th className="num" title="On hand minus stock reserved for open jobs">Available</th>
              <th className="num">On hand</th>
              <th className="num">Reserved</th>
              <th className="num">On order</th>
              <th className="num">Reorder at</th>
              <th title="Days of stock left at the current rate of use">Runway</th>
              <th className="act" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              // Patli bar: available kitna hai reorder point ke muqable (lakeer = reorder point).
              const scale = Math.max(1, r.available + r.onOrder, r.reorderPoint * 2);
              return (
                <tr key={r.sku} className={data.highlight === r.sku ? "flash" : undefined}>
                  <td className="product">
                    <strong>{r.name}</strong>
                    <span className="muted small">
                      {r.sku} · {label(r.category)}
                    </span>
                    <span className="level" aria-hidden="true">
                      <span style={{ width: `${(Math.max(0, r.available) / scale) * 100}%`, background: r.low ? "var(--bad)" : "var(--stock)" }} />
                      <span style={{ width: `${(r.onOrder / scale) * 100}%`, background: "var(--ship)", opacity: 0.45 }} />
                      <i style={{ left: `${(r.reorderPoint / scale) * 100}%` }} />
                    </span>
                  </td>
                  <td className="num">
                    <span className={r.low ? "pill bad" : "qty"}>{r.available}</span>
                  </td>
                  <td className="num">{r.onHand}</td>
                  <td className="num muted">{r.reserved || "–"}</td>
                  <td className="num">{r.onOrder ? <span className="pill info">{r.onOrder}</span> : <span className="muted">–</span>}</td>
                  <td className="num muted">{r.reorderPoint}</td>
                  <td>
                    <span className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                      <RunwayPill days={r.daysOfCover} runway={r.runway} date={r.stockoutDate} lead={r.leadTimeDays} />
                      {r.stockoutDate && <span className="muted small mono">{r.stockoutDate.slice(5)}</span>}
                    </span>
                  </td>
                  <td className="act">
                    {r.low || r.runway === "critical" ? (
                      <button className="chip" onClick={() => reorder(r)}>Reorder</button>
                    ) : (
                      <button className="chip ghost" onClick={() => ask(`Show the stock history of ${r.name} (${r.sku}).`)} title="Deliveries, installations, counts and write-offs">
                        History
                      </button>
                    )}
                  </td>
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
