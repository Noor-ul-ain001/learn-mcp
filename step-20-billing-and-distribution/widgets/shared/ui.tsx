// Step 19: chhoti widget library. Har component ke props ek jaise (title, rows ya value, format), rang host ke
// theme se (styles.css ke CSS variables), aur koi chart library nahi: sirf SVG, taake bundle chhota rahe aur
// screen reader har number parh sake (har chart ke saath ek chhupi hui table ya aria-label).
import { useId, useState, type ReactNode } from "react";

export const fmtPkr = (n: number) =>
  new Intl.NumberFormat("en-PK", { style: "currency", currency: "PKR", maximumFractionDigits: 0 }).format(n);
export const fmtCompact = (n: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
export const fmtCount = (n: number) => new Intl.NumberFormat("en").format(n);

/** Rangon ki fixed series (categories): host ke light/dark dono mein parhne layak. */
export const SERIES = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
];

export function Card({ title, aside, children, wide }: { title: string; aside?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <section className={`card${wide ? " wide" : ""}`} aria-label={title}>
      <header className="card-head">
        <h2>{title}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}

/** KPI tile: bara number, aur pichhle period ke muqable mein badlav (▲ hara, ▼ laal). */
export function KpiCard({ label, value, deltaPct, previous }: { label: string; value: string; deltaPct: number | null; previous?: string }) {
  const dir = deltaPct === null ? "flat" : deltaPct > 0 ? "up" : deltaPct < 0 ? "down" : "flat";
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      <div className={`delta ${dir}`}>
        {deltaPct === null ? "no earlier data" : `${dir === "up" ? "▲" : dir === "down" ? "▼" : "■"} ${Math.abs(deltaPct)}%`}
        {previous && deltaPct !== null && <span className="muted"> vs {previous}</span>}
      </div>
    </div>
  );
}

/** Area chart (mahine-war trend). Har point par focus/hover se tooltip; chhupi table screen reader ke liye. */
export function AreaChart({ points, format }: { points: { label: string; value: number; extra?: string }[]; format: (n: number) => string }) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);
  if (points.length === 0) return <p className="muted">No data in this period.</p>;
  const W = 560;
  const H = 180;
  const pad = { l: 22, r: 22, t: 14, b: 26 }; // l/r: pehle aur aakhri mahine ka label na kate
  const max = Math.max(1, ...points.map((p) => p.value));
  const step = points.length > 1 ? (W - pad.l - pad.r) / (points.length - 1) : 0;
  const x = (i: number) => pad.l + (points.length > 1 ? i * step : (W - pad.l - pad.r) / 2);
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(1)},${H - pad.b} L${x(0).toFixed(1)},${H - pad.b} Z`;
  const every = Math.ceil(points.length / 6);
  const h = hover === null ? null : points[hover];
  return (
    <div className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Trend: ${points.map((p) => `${p.label} ${format(p.value)}`).join(", ")}`}>
        <defs>
          <linearGradient id={`g${id}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--chart-1)" stopOpacity="0.35" />
            <stop offset="100%" stopColor="var(--chart-1)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={pad.l} x2={W - pad.r} y1={y(max * f)} y2={y(max * f)} className="grid" />
        ))}
        <path d={area} fill={`url(#g${id})`} />
        <path d={line} fill="none" stroke="var(--chart-1)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        {points.map((p, i) => (
          <g key={p.label}>
            <circle
              cx={x(i)}
              cy={y(p.value)}
              r={hover === i ? 5 : 3.5}
              className="dot"
              tabIndex={0}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
            >
              <title>{`${p.label}: ${format(p.value)}${p.extra ? ` · ${p.extra}` : ""}`}</title>
            </circle>
            {i % every === 0 && (
              <text x={x(i)} y={H - 8} textAnchor="middle" className="axis">
                {p.label}
              </text>
            )}
          </g>
        ))}
      </svg>
      <div className="tip" aria-live="polite">
        {h ? (
          <>
            <strong>{h.label}</strong> · {format(h.value)}
            {h.extra ? ` · ${h.extra}` : ""}
          </>
        ) : (
          <span className="muted">Peak {format(max)} · hover or tab to a month</span>
        )}
      </div>
    </div>
  );
}

/** Donut (share). Beech mein total; legend mein naam aur %. */
export function Donut({ slices, centerLabel, centerValue }: { slices: { label: string; value: number; share: number }[]; centerLabel: string; centerValue: string }) {
  if (slices.length === 0) return <p className="muted">No data in this period.</p>;
  const R = 52;
  const C = 2 * Math.PI * R;
  let offset = 0;
  return (
    <div className="donut">
      <svg viewBox="0 0 140 140" role="img" aria-label={slices.map((s) => `${s.label} ${s.share}%`).join(", ")}>
        <circle cx="70" cy="70" r={R} fill="none" stroke="var(--bg-2)" strokeWidth="18" />
        {slices.map((s, i) => {
          const len = (s.share / 100) * C;
          const el = (
            <circle
              key={s.label}
              cx="70"
              cy="70"
              r={R}
              fill="none"
              stroke={SERIES[i % SERIES.length]}
              strokeWidth="18"
              strokeDasharray={`${Math.max(0, len - 1.5)} ${C}`}
              strokeDashoffset={-offset}
              transform="rotate(-90 70 70)"
            >
              <title>{`${s.label}: ${s.share}%`}</title>
            </circle>
          );
          offset += len;
          return el;
        })}
        <text x="70" y="66" textAnchor="middle" className="donut-value">
          {centerValue}
        </text>
        <text x="70" y="84" textAnchor="middle" className="axis">
          {centerLabel}
        </text>
      </svg>
      <ul className="legend">
        {slices.map((s, i) => (
          <li key={s.label}>
            <span className="swatch" style={{ background: SERIES[i % SERIES.length] }} />
            <span className="legend-name">{s.label}</span>
            <span className="num">{s.share}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Ranking: naam, patli bar aur raqam. onPick ho to har row button hai. */
export function RankList({ rows, format, sub, onPick }: { rows: { label: string; value: number; sub?: string }[]; format: (n: number) => string; sub?: string; onPick?: (label: string) => void }) {
  if (rows.length === 0) return <p className="muted">Nothing to rank in this period.</p>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ol className="rank" aria-label={sub}>
      {rows.map((r, i) => {
        const body = (
          <>
            <span className="rank-n">{i + 1}</span>
            <span className="rank-main">
              <span className="rank-label">{r.label}</span>
              <span className="rank-bar" aria-hidden="true">
                <span style={{ width: `${(r.value / max) * 100}%` }} />
              </span>
              {r.sub && <span className="rank-sub">{r.sub}</span>}
            </span>
            <span className="num rank-value">{format(r.value)}</span>
          </>
        );
        return <li key={r.label}>{onPick ? <button className="rank-btn" onClick={() => onPick(r.label)} title={`Ask about ${r.label}`}>{body}</button> : <div className="rank-btn">{body}</div>}</li>;
      })}
    </ol>
  );
}

/** Gol progress (target ke muqable). */
export function ProgressRing({ pct, label, sub }: { pct: number; label: string; sub: string }) {
  const R = 46;
  const C = 2 * Math.PI * R;
  const shown = Math.min(100, Math.max(0, pct));
  const reached = pct >= 100;
  return (
    <div className="ring">
      <svg viewBox="0 0 120 120" role="img" aria-label={`${label}: ${pct}%`}>
        <circle cx="60" cy="60" r={R} fill="none" stroke="var(--bg-2)" strokeWidth="12" />
        <circle
          cx="60"
          cy="60"
          r={R}
          fill="none"
          stroke={reached ? "var(--good)" : "var(--chart-1)"}
          strokeWidth="12"
          strokeLinecap="round"
          strokeDasharray={`${(shown / 100) * C} ${C}`}
          transform="rotate(-90 60 60)"
        />
        <text x="60" y="64" textAnchor="middle" className="donut-value">
          {Math.round(pct)}%
        </text>
      </svg>
      <div>
        <div className="kpi-label">{label}</div>
        <div className={reached ? "good" : "muted"}>{sub}</div>
      </div>
    </div>
  );
}
