import type { ReactNode } from "react";
import { count, money } from "../shared/use-tool-result";

// The widget library (step 19): small components every screen composes, so
// the sales chart, the orders table and the dashboard look and behave the
// same. Each takes plain data (the shapes in src/widgets/contracts.ts) and
// draws it with the host's style variables (widgets/shared/styles.css).
// Plain SVG and HTML, no chart library: nothing to load from a CDN.
//
// All text is rendered by React as text, never as HTML: names come from the
// database and could contain anything (book lesson 20.7).

export interface Group {
  label: string;
  orders: number;
  units: number;
  revenue: number;
}

/** A titled section of a screen. */
export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card" aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** "2026-03" → "Mar 26": short, and still clear when the range crosses a year. */
export function monthLabel(label: string): string {
  const [year, month] = label.split("-");
  const name = new Date(Date.UTC(Number(year), Number(month) - 1, 1)).toLocaleString(undefined, { month: "short", timeZone: "UTC" });
  return `${name} ${year?.slice(2) ?? ""}`;
}

/** Headline numbers as a row of cards. */
export function KpiCards({ items }: { items: Array<{ label: string; value: string }> }) {
  return (
    <dl className="kpis">
      {items.map((k) => (
        <div key={k.label} className="kpi">
          <dt>{k.label}</dt>
          <dd>{k.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Revenue by month as columns, oldest on the left. */
export function ColumnChart({ groups, height = 220 }: { groups: Group[]; height?: number }) {
  const max = Math.max(1, ...groups.map((g) => g.revenue));
  const width = 640, pad = 28;
  const slot = (width - pad) / Math.max(1, groups.length);
  return (
    <svg viewBox={`0 0 ${width} ${height + 24}`} role="img" aria-label={`Revenue by month, ${groups.length} months`} className="chart">
      {groups.map((g, i) => {
        const h = (g.revenue / max) * (height - pad);
        const x = pad + i * slot + slot * 0.15;
        return (
          <g key={g.label}>
            <rect x={x} y={height - h} width={slot * 0.7} height={h} rx={3} className="bar">
              <title>{`${g.label}: ${money(g.revenue)} from ${count(g.orders)} orders`}</title>
            </rect>
            {groups.length <= 18 || i % 2 === 0 ? (
              <text x={x + slot * 0.35} y={height + 16} textAnchor="middle" className="axis">
                {monthLabel(g.label)}
              </text>
            ) : null}
          </g>
        );
      })}
      <line x1={pad} x2={width} y1={height} y2={height} className="baseline" />
    </svg>
  );
}

/** A ranking (products, customers) as horizontal bars, highest first. */
export function BarList({ groups, label }: { groups: Group[]; label: string }) {
  const max = Math.max(1, ...groups.map((g) => g.revenue));
  return (
    <ul className="bars" aria-label={label}>
      {groups.map((g) => (
        <li key={g.label}>
          <span className="bar-label" title={g.label}>{g.label}</span>
          <span className="bar-track" aria-hidden="true">
            <span className="bar-fill" style={{ width: `${(g.revenue / max) * 100}%` }} />
          </span>
          <span className="num">{money(g.revenue)}</span>
        </li>
      ))}
    </ul>
  );
}

export interface Column<Row> {
  header: string;
  cell: (row: Row) => string;
  numeric?: boolean;
}

/** A plain table: the accessible fallback for every chart, and the orders list. */
export function DataTable<Row>({ rows, columns, rowKey }: { rows: Row[]; columns: Array<Column<Row>>; rowKey: (row: Row) => string }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{columns.map((c) => <th key={c.header} className={c.numeric ? "num" : undefined}>{c.header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={rowKey(r)}>{columns.map((c) => <td key={c.header} className={c.numeric ? "num" : undefined}>{c.cell(r)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The table columns for sales groups, shared by the chart's "Show as table" and the dashboard. */
export function groupColumns(first: string): Array<Column<Group>> {
  return [
    { header: first, cell: (g) => g.label },
    { header: "Orders", cell: (g) => count(g.orders), numeric: true },
    { header: "Units", cell: (g) => count(g.units), numeric: true },
    { header: "Revenue", cell: (g) => money(g.revenue), numeric: true },
  ];
}
