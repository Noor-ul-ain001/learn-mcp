import type { ReactNode } from "react";
import type { StockRow } from "../../src/widgets/contracts";

// The widget library: small components every screen composes, so the stock
// table, the reorder form, the purchase-order card and the dashboard look and
// behave the same. Each takes plain data (the shapes in
// src/widgets/contracts.ts) and draws it with the host's style variables
// (widgets/shared/styles.css). Plain SVG and HTML, no chart library: nothing
// to load from a CDN.
//
// All text is rendered by React as text, never as HTML: names come from the
// database and could contain anything (book lesson 20.7).

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

/** A titled section of a screen. */
export function Card({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="card" aria-label={title}>
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 2 }}>
        <h2>{title}</h2>
        {aside ?? null}
      </div>
      {children}
    </section>
  );
}

/** Headline numbers as a row of tiles, each with an optional tone on its left edge. */
export function KpiCards({ items }: { items: Array<{ label: string; value: string; tone?: Tone }> }) {
  return (
    <dl className="kpis">
      {items.map((k) => (
        <div key={k.label} className={`kpi ${k.tone ?? ""}`}>
          <dt>{k.label}</dt>
          <dd>{k.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const STOCK_LABEL: Record<StockRow["status"], string> = { ok: "In stock", low: "Low", out: "Out" };

/** A status pill: always a word, never colour alone. */
export function Pill({ tone, children }: { tone: "ok" | "low" | "out" | "bad" | "info" | "neutral"; children: ReactNode }) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

export function StockPill({ status }: { status: StockRow["status"] }) {
  return <Pill tone={status}>{STOCK_LABEL[status]}</Pill>;
}

/** On hand against twice the reorder point; the tick marks the reorder point. */
export function Gauge({ row }: { row: Pick<StockRow, "on_hand" | "reorder_point" | "status"> }) {
  const scale = Math.max(1, row.reorder_point * 2);
  const share = Math.max(0, Math.min(100, (row.on_hand / scale) * 100));
  return (
    <span className={`gauge ${row.status}`} aria-hidden="true">
      <span style={{ width: `${share}%` }} />
      <i />
    </span>
  );
}

export interface Column<Row> {
  header: string;
  cell: (row: Row) => ReactNode;
  numeric?: boolean;
  className?: string;
}

/** A plain table: the accessible fallback for every chart, and every list. */
export function DataTable<Row>({ rows, columns, rowKey, footer }: { rows: Row[]; columns: Array<Column<Row>>; rowKey: (row: Row) => string; footer?: ReactNode }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{columns.map((c) => <th key={c.header} className={c.numeric ? "num" : undefined}>{c.header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={rowKey(r)}>{columns.map((c) => <td key={c.header} className={[c.numeric ? "num" : "", c.className ?? ""].join(" ").trim() || undefined}>{c.cell(r)}</td>)}</tr>
          ))}
          {footer ?? null}
        </tbody>
      </table>
    </div>
  );
}

/** Units in and out per day, as paired columns, oldest on the left. */
export function TrendBars({ days }: { days: Array<{ day: string; units_in: number; units_out: number }> }) {
  const max = Math.max(1, ...days.flatMap((d) => [d.units_in, d.units_out]));
  const width = 560, height = 110, pad = 4;
  const slot = width / Math.max(1, days.length);
  const bar = Math.max(2, slot * 0.32);
  const h = (v: number) => (v / max) * (height - pad);
  return (
    <>
      <svg viewBox={`0 0 ${width} ${height + 18}`} role="img" aria-label={`Units in and out per day, ${days.length} days`} className="trend">
        {days.map((d, i) => {
          const x = i * slot + slot / 2;
          return (
            <g key={d.day}>
              <rect x={x - bar - 1} y={height - h(d.units_in)} width={bar} height={h(d.units_in)} rx={2} className="in">
                <title>{`${d.day}: ${d.units_in} in`}</title>
              </rect>
              <rect x={x + 1} y={height - h(d.units_out)} width={bar} height={h(d.units_out)} rx={2} className="out">
                <title>{`${d.day}: ${d.units_out} out`}</title>
              </rect>
              {i % 2 === 0 ? <text x={x} y={height + 14} textAnchor="middle" className="axis">{d.day.slice(8)}</text> : null}
            </g>
          );
        })}
        <line x1={0} x2={width} y1={height} y2={height} className="base" />
      </svg>
      <div className="legend"><span>In (deliveries, counts up)</span><span className="out">Out (sales, write-offs)</span></div>
    </>
  );
}
