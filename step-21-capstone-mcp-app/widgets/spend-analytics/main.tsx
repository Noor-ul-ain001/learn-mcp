// Spend analytics (show_spend_analytics). Upar teen KPI: period ka kharch (pichhle period ke muqable), is mahine ki
// raftar se andaza, aur vendors ki ginti. Phir mahine-war bars, budget ki lakeer ke saath (budget se upar = laal); vendor
// share ki patti; department ka kharch apne budget ke muqable; aur sab se zyada kharch wale products. "3 / 6 / 12
// months" tool dobara chalata hai (callServerTool). Koi chart library nahi: sirf SVG, har bar ka label screen reader ke liye.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./spend.css";
import { compact, money } from "../shared/format";
import { Empty, ErrorState, Icon, Loading } from "../shared/icons";
import { textOf, useToolData } from "../shared/useToolData";

type Data = {
  months: number;
  total: number;
  previousTotal: number;
  deltaPct: number | null;
  byMonth: { month: string; label: string; spend: number; budget: number }[];
  byVendor: { vendor: string; spend: number; orders: number; share: number }[];
  byDepartment: { department: string; spend: number; budget: number; usedPct: number }[];
  topProducts: { sku: string; name: string; quantity: number; spend: number }[];
  thisMonth: { spent: number; budget: number; projected: number; dayOfMonth: number; daysInMonth: number };
};

const COLORS = ["var(--buy)", "var(--ship)", "var(--stock)", "var(--install)", "var(--info)", "var(--good)", "var(--warn)", "var(--muted)"];

function MonthBars({ rows }: { rows: Data["byMonth"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 560;
  const H = 170;
  const pad = { l: 40, r: 8, t: 10, b: 22 };
  const budget = rows[0]?.budget ?? 0;
  const max = Math.max(1, budget * 1.1, ...rows.map((r) => r.spend));
  const slot = (W - pad.l - pad.r) / rows.length;
  const bw = Math.min(42, slot * 0.62);
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const h = hover === null ? null : rows[hover];
  return (
    <div className="bars">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Spend by month: ${rows.map((r) => `${r.label} ${money(r.spend)}`).join(", ")}. Monthly budget ${money(budget)}.`}>
        {[0.5, 1].map((f) => (
          <g key={f}>
            <line x1={pad.l} x2={W - pad.r} y1={y(max * f)} y2={y(max * f)} className="grid" />
            <text x={pad.l - 6} y={y(max * f) + 3} textAnchor="end" className="axis">{compact(max * f)}</text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x = pad.l + i * slot + (slot - bw) / 2;
          const cls = r.spend > r.budget && r.budget > 0 ? "bar over" : i === rows.length - 1 ? "bar now" : "bar";
          return (
            <g key={r.month} tabIndex={0} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(i)} onBlur={() => setHover(null)}>
              <rect x={x} y={y(r.spend)} width={bw} height={Math.max(0, H - pad.b - y(r.spend))} rx="2" className={cls}>
                <title>{`${r.label}: ${money(r.spend)}`}</title>
              </rect>
              <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="axis">{r.label}</text>
            </g>
          );
        })}
        {budget > 0 && <line x1={pad.l} x2={W - pad.r} y1={y(budget)} y2={y(budget)} className="budget-line" />}
      </svg>
      <div className="small" aria-live="polite">
        {h ? (
          <>
            <strong>{h.label}</strong> · {money(h.spend)} {h.budget > 0 && <span className="muted">({Math.round((h.spend / h.budget) * 100)}% of budget)</span>}
          </>
        ) : (
          <span className="muted">
            <span style={{ color: "var(--warn)" }}>- - -</span> monthly budget {money(budget)} · hover or tab to a month
          </span>
        )}
      </div>
    </div>
  );
}

function Spend() {
  const { app, data, setData, error } = useToolData<Data>("SpendAnalytics");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Adding up purchase orders…" rows={5} />;
  const d = data;
  const ask = (text: string) => app?.sendMessage({ role: "user", content: [{ type: "text", text }] });

  async function period(months: number) {
    if (!app || months === d.months) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await app.callServerTool({ name: "show_spend_analytics", arguments: { months } });
      if (r.isError) throw new Error(textOf(r));
      setData(r.structuredContent as Data);
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Could not refresh.");
    } finally {
      setBusy(false);
    }
  }

  const t = d.thisMonth;
  const overPace = t.budget > 0 && t.projected > t.budget;
  return (
    <main className={`sl${busy ? " loading" : ""}`}>
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--buy)" }}><Icon.chart size={16} /></span>
          <div>
            <span className="eyebrow">Spend analytics · last {d.months} month{d.months === 1 ? "" : "s"}</span>
            <h1>{money(d.total)}</h1>
          </div>
        </div>
        <div className="row" role="group" aria-label="Period">
          {[3, 6, 12].map((m) => (
            <button key={m} className="chip" aria-pressed={d.months === m} disabled={busy} onClick={() => period(m)}>
              {m} mo
            </button>
          ))}
        </div>
      </header>

      <section className="kpis" aria-label="Key numbers">
        <div className="kpi-tile">
          <span className="eyebrow">vs previous {d.months} mo</span>
          <span className="big">{d.deltaPct === null ? "—" : `${d.deltaPct > 0 ? "▲" : d.deltaPct < 0 ? "▼" : ""} ${Math.abs(d.deltaPct)}%`}</span>
          <span className="muted small">{money(d.previousTotal)} before</span>
        </div>
        <div className="kpi-tile">
          <span className="eyebrow">This month, on pace for</span>
          <span className="big" style={{ color: overPace ? "var(--bad)" : undefined }}>{compact(t.projected)}</span>
          <span className={overPace ? "pill bad" : "pill good"} style={{ justifySelf: "start" }}>
            {t.budget > 0 ? `${Math.round((t.projected / t.budget) * 100)}% of ${compact(t.budget)}` : "no budget set"}
          </span>
        </div>
        <div className="kpi-tile">
          <span className="eyebrow">Spent so far</span>
          <span className="big">{compact(t.spent)}</span>
          <span className="muted small">day {t.dayOfMonth} of {t.daysInMonth}</span>
        </div>
      </section>

      {d.total === 0 ? (
        <Empty icon={<Icon.chart />} title="No purchase orders in this period" hint="Spend appears once approved requests become purchase orders." />
      ) : (
        <>
          <section className="panel stage buy" aria-label="Spend by month">
            <h2>Spend by month</h2>
            <MonthBars rows={d.byMonth} />
          </section>

          <div className="split">
            <section className="panel stage ship" aria-label="By vendor">
              <h2>By vendor</h2>
              <div className="share" role="img" aria-label={d.byVendor.map((v) => `${v.vendor} ${v.share}%`).join(", ")}>
                {d.byVendor.map((v, i) => (
                  <span key={v.vendor} style={{ width: `${v.share}%`, background: COLORS[i % COLORS.length] }} title={`${v.vendor}: ${v.share}%`} />
                ))}
              </div>
              <ul className="vendor-list">
                {d.byVendor.map((v, i) => (
                  <li key={v.vendor}>
                    <span className="sw" style={{ background: COLORS[i % COLORS.length] }} />
                    <button className="linkish" style={{ minHeight: 32 }} onClick={() => ask(`How reliable is ${v.vendor}? Show the vendor scorecard.`)}>{v.vendor}</button>
                    <span className="muted small">{v.orders} PO{v.orders === 1 ? "" : "s"}</span>
                    <span className="num mono">{compact(v.spend)}</span>
                  </li>
                ))}
              </ul>
            </section>
            <section className="panel stage buy" aria-label="By department">
              <h2>By department · vs budget</h2>
              {d.byDepartment.map((x) => (
                <div key={x.department} className="dept">
                  <div className="row small">
                    <strong>{x.department}</strong>
                    <span className="spacer" />
                    <span className="mono">{compact(x.spend)} / {compact(x.budget)}</span>
                  </div>
                  <div className="meter" aria-label={`${x.department}: ${x.usedPct}% of budget`}>
                    <span style={{ width: `${Math.min(100, x.usedPct)}%`, background: x.usedPct > 100 ? "var(--bad)" : x.usedPct > 80 ? "var(--warn)" : "var(--buy)" }} />
                  </div>
                </div>
              ))}
            </section>
          </div>

          <section className="panel stage stock" aria-label="Top products">
            <h2>Top products by spend</h2>
            <table className="tight top-products">
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num">Units</th>
                  <th className="num">Spend</th>
                </tr>
              </thead>
              <tbody>
                {d.topProducts.map((p) => (
                  <tr key={p.sku}>
                    <td>
                      {p.name} <span className="muted small">{p.sku}</span>
                    </td>
                    <td className="num">{p.quantity}</td>
                    <td className="num">{money(p.spend)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
      {note && <p className="error small" role="alert">{note}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Spend />
  </StrictMode>,
);
