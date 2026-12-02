// Step 19: "command deck" ke apne components. Generic library (shared/ui.tsx) ke upar dashboard ka khaas roop:
//   Hero        sab se bara number (revenue) aur us ke peeche poore period ka trend
//   Ticker      baqi KPIs, har ek ke neeche "ab" aur "pehle" ki do patli bars (farq aankh se dikhe)
//   Treemap     category share, rectangles ka size revenue ke hisaab se (donut se zyada naam parhne ki jagah)
//   Podium      top 3 seerhiyon par (2, 1, 3), baqi neeche list mein; har naam click par chat mein sawal
//   RiskLane    at-risk customers ek timeline par: kitne din se order nahi (45 se aage), rang khatre ke hisaab se
//   Gauge       aadha daira, target ke muqable mahine ka revenue
// Sab SVG ya CSS, koi chart library nahi; har chart ka aria-label mein poora data, taake screen reader parh sake.
import type { ReactNode } from "react";
import { AreaChart, fmtCount, fmtPkr, SERIES } from "../shared/ui";

export type Kpi = { key: string; label: string; value: number; unit: "PKR" | "count"; previous: number | null; deltaPct: number | null };
export const fmtKpi = (k: Kpi, v: number) => (k.unit === "PKR" ? fmtPkr(v) : fmtCount(v));

export function Panel({ area, label, aside, children }: { area: string; label: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className={`panel${area === "gauge" ? " lead" : ""}`} style={{ gridArea: area }} aria-label={label}>
      <header className="panel-head">
        <h2>{label}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}

function Delta({ pct }: { pct: number | null }) {
  if (pct === null) return <span className="pill flat">new</span>;
  const dir = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
  return (
    <span className={`pill ${dir}`}>
      {dir === "up" ? "▲" : dir === "down" ? "▼" : "■"} {Math.abs(pct)}%
    </span>
  );
}

/** Hero: revenue bara, aur trend ho to us ke neeche poori chaurai mein. */
export function Hero({ kpi, trend, format }: { kpi: Kpi; trend?: { label: string; value: number; extra?: string }[]; format: (n: number) => string }) {
  return (
    <section className="panel hero lead" style={{ gridArea: "hero" }} aria-label={kpi.label}>
      <div className="hero-top">
        <span className="eyebrow">{kpi.label}</span>
        <Delta pct={kpi.deltaPct} />
      </div>
      <div className="hero-value">{fmtKpi(kpi, kpi.value)}</div>
      {kpi.previous !== null && <div className="muted hero-sub">{fmtKpi(kpi, kpi.previous)} in the previous period</div>}
      {trend && trend.length > 0 ? (
        <AreaChart points={trend} format={format} />
      ) : (
        // Trend na ho (customers, products, month close) to ab aur pehle ka farq do moti bars mein.
        kpi.previous !== null && (
          <div className="twin hero-twin" aria-hidden="true">
            <span className="bar now" style={{ width: `${(kpi.value / Math.max(1, kpi.value, kpi.previous)) * 100}%` }} />
            <span className="bar before" style={{ width: `${(kpi.previous / Math.max(1, kpi.value, kpi.previous)) * 100}%` }} />
          </div>
        )
      )}
    </section>
  );
}

/** Ticker: har KPI ke liye ab aur pehle ki do bars, sab se bare ke muqable mein. */
export function Ticker({ kpis }: { kpis: Kpi[] }) {
  return (
    <section className="panel ticker lead" style={{ gridArea: "ticker" }} aria-label="Key numbers">
      {kpis.map((k) => {
        const max = Math.max(1, k.value, k.previous ?? 0);
        return (
          <div className="tick" key={k.key}>
            <div className="tick-row">
              <span className="eyebrow">{k.label}</span>
              <Delta pct={k.deltaPct} />
            </div>
            <div className="tick-value">{fmtKpi(k, k.value)}</div>
            <div className="twin" aria-label={`${k.label}: ${fmtKpi(k, k.value)} now${k.previous === null ? "" : `, ${fmtKpi(k, k.previous)} before`}`}>
              <span className="bar now" style={{ width: `${(k.value / max) * 100}%` }} />
              {k.previous !== null && <span className="bar before" style={{ width: `${(k.previous / max) * 100}%` }} />}
            </div>
          </div>
        );
      })}
      <div className="legend-mini muted" aria-hidden="true">
        <span className="key now" /> now <span className="key before" /> previous
      </div>
    </section>
  );
}

type Box = { label: string; value: number; share: number; i: number; x: number; y: number; w: number; h: number };

/** Treemap ka simple layout: items ko do barabar hisson mein baanto, lambi taraf se kaato, phir dohrao. */
function split(items: Omit<Box, "x" | "y" | "w" | "h">[], x: number, y: number, w: number, h: number, out: Box[]) {
  if (items.length === 0) return;
  if (items.length === 1) {
    out.push({ ...items[0], x, y, w, h });
    return;
  }
  const total = items.reduce((s, it) => s + it.value, 0) || 1;
  let acc = 0;
  let cut = 1;
  for (; cut < items.length; cut++) {
    acc += items[cut - 1].value;
    if (acc >= total / 2) break;
  }
  const a = items.slice(0, cut);
  const f = a.reduce((s, it) => s + it.value, 0) / total;
  if (w >= h) {
    split(a, x, y, w * f, h, out);
    split(items.slice(cut), x + w * f, y, w * (1 - f), h, out);
  } else {
    split(a, x, y, w, h * f, out);
    split(items.slice(cut), x, y + h * f, w, h * (1 - f), out);
  }
}

export function Treemap({ slices, format }: { slices: { label: string; value: number; share: number }[]; format: (n: number) => string }) {
  if (slices.length === 0) return <p className="muted">No data in this period.</p>;
  const boxes: Box[] = [];
  // Container 100 x 60 "units" (aspect ratio CSS se); lambi taraf pehle kaati jati hai.
  split(
    slices.filter((s) => s.value > 0).map((s, i) => ({ ...s, i })),
    0,
    0,
    100,
    60,
    boxes,
  );
  return (
    <div className="treemap" role="img" aria-label={slices.map((s) => `${s.label} ${s.share}%`).join(", ")}>
      {boxes.map((b) => (
        <div
          key={b.label}
          className="tile"
          title={`${b.label}: ${format(b.value)} (${b.share}%)`}
          style={{ left: `${b.x}%`, top: `${(b.y / 60) * 100}%`, width: `${b.w}%`, height: `${(b.h / 60) * 100}%`, background: SERIES[b.i % SERIES.length] }}
        >
          {b.w * b.h > 140 && (
            <>
              <span className="tile-name">{b.label}</span>
              <span className="tile-share">{b.share}%</span>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

/** Podium: 2-1-3 seerhiyan, baqi neeche. onPick se naam par click chat mein agla sawal bhejta hai. */
export function Podium({ rows, format, onPick }: { rows: { label: string; value: number; sub: string }[]; format: (n: number) => string; onPick: (label: string) => void }) {
  if (rows.length === 0) return <p className="muted">Nothing to rank in this period.</p>;
  const max = Math.max(1, rows[0].value);
  const order = [0, 1, 2].filter((i) => rows[i]);
  return (
    <div>
      <ol className="podium" aria-label="Top three">
        {order.map((i) => (
          <li key={rows[i].label} className={`step s${i + 1}`} style={{ order: i === 0 ? 2 : i === 1 ? 1 : 3 }}>
            <button className="step-btn" onClick={() => onPick(rows[i].label)} title={`Ask about ${rows[i].label}`}>
              <span className="step-name">{rows[i].label}</span>
              <span className="step-value">{format(rows[i].value)}</span>
              <span className="step-block" style={{ height: `${28 + (rows[i].value / max) * 52}px` }}>
                {i + 1}
              </span>
            </button>
          </li>
        ))}
      </ol>
      {rows.length > 3 && (
        <ol className="runners" start={4}>
          {rows.slice(3).map((r, j) => (
            <li key={r.label}>
              <button className="runner" onClick={() => onPick(r.label)}>
                <span className="rank-n">{j + 4}</span>
                <span className="runner-name">{r.label}</span>
                <span className="muted">{r.sub}</span>
                <span className="num">{format(r.value)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** RiskLane: har customer ek row, marker us din par jitne din se order nahi aaya. 45-89 peela, 90+ laal. */
export function RiskLane({ rows, onPlan }: { rows: { customer: string; lastOrder: string; daysSince: number; lifetimeRevenue: number }[]; onPlan: (customer: string) => void }) {
  if (rows.length === 0) return <p className="good">Every customer has ordered in the last 45 days.</p>;
  const lo = 45;
  const hi = Math.max(120, ...rows.map((r) => r.daysSince)) + 10;
  const pos = (d: number) => ((d - lo) / (hi - lo)) * 100;
  const maxLife = Math.max(1, ...rows.map((r) => r.lifetimeRevenue));
  return (
    <div className="lane">
      <div className="lane-axis" aria-hidden="true">
        <span style={{ left: "0%" }}>45d</span>
        <span style={{ left: `${pos(90)}%` }}>90d</span>
        <span style={{ left: "100%" }}>{hi}d</span>
      </div>
      {rows.map((r) => (
        <div className="lane-row" key={r.customer}>
          <div className="lane-who">
            <strong>{r.customer}</strong>
            <span className="muted">
              {fmtPkr(r.lifetimeRevenue)} lifetime · last {r.lastOrder}
            </span>
          </div>
          <div className="lane-track" role="img" aria-label={`${r.customer}: ${r.daysSince} days since last order`}>
            <span className="zone warn" style={{ width: `${pos(90)}%` }} />
            <span className="zone bad" style={{ left: `${pos(90)}%`, right: 0 }} />
            <span
              className={`marker ${r.daysSince >= 90 ? "bad" : "warn"}`}
              style={{ left: `${pos(r.daysSince)}%`, width: `${10 + (r.lifetimeRevenue / maxLife) * 10}px`, height: `${10 + (r.lifetimeRevenue / maxLife) * 10}px` }}
            />
            <span className="marker-label" style={{ left: `${pos(r.daysSince)}%` }}>
              {r.daysSince}d
            </span>
          </div>
          <button className="lane-btn" onClick={() => onPlan(r.customer)}>
            Win back
          </button>
        </div>
      ))}
    </div>
  );
}

/** Gauge: aadha daira 0 se 100% (aur aage bhi, sui 100% par ruk jati hai). */
export function Gauge({ pct, label, sub, reached }: { pct: number; label: string; sub: string; reached: boolean }) {
  const shown = Math.min(100, Math.max(0, pct));
  const R = 80;
  const arc = Math.PI * R;
  const angle = Math.PI * (1 - shown / 100);
  const nx = 100 + Math.cos(angle) * (R - 18);
  const ny = 100 - Math.sin(angle) * (R - 18);
  return (
    <div className="gauge">
      <svg viewBox="0 0 200 116" role="img" aria-label={`${label}: ${pct}%`}>
        <path d="M20 100 A80 80 0 0 1 180 100" fill="none" stroke="var(--bg-2)" strokeWidth="16" strokeLinecap="round" />
        <path
          d="M20 100 A80 80 0 0 1 180 100"
          fill="none"
          stroke={reached ? "var(--good)" : "var(--chart-1)"}
          strokeWidth="16"
          strokeLinecap="round"
          strokeDasharray={`${(shown / 100) * arc} ${arc}`}
        />
        <line x1="100" y1="100" x2={nx} y2={ny} stroke="var(--text)" strokeWidth="3" strokeLinecap="round" />
        <circle cx="100" cy="100" r="6" fill="var(--text)" />
      </svg>
      <div className="gauge-pct">{Math.round(pct)}%</div>
      <div className="eyebrow">{label}</div>
      <div className={reached ? "good" : "muted"}>{sub}</div>
    </div>
  );
}
