// Vendor scorecard (show_vendor_scorecard). Har vendor ek row: grade ka bara harf (A/B/C), waqt par delivery ki ring,
// kharch, average deri aur abhi late POs. Sort: grade, kharch, ya on-time (widget mein, data dobara nahi mangta).
// Vendor ka note untrusted text: sirf text ki tarah, chhota aur italic.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./score.css";
import { compact } from "../shared/format";
import { Empty, ErrorState, Icon, Loading } from "../shared/icons";
import { useToolData } from "../shared/useToolData";

type V = {
  vendor: string; country: string; leadTimeDays: number; orders: number; spend: number; delivered: number; onTime: number; onTimePct: number | null;
  avgDaysLate: number | null; open: number; lateNow: number; rejected: number; notes: string | null; grade: "A" | "B" | "C" | "new";
};
type Data = { vendors: V[] };
const SORTS = { spend: "Spend", onTime: "On time", grade: "Grade" } as const;
const GRADE_RANK = { A: 0, B: 1, C: 2, new: 3 };

function Ring({ pct }: { pct: number | null }) {
  const R = 16;
  const C = 2 * Math.PI * R;
  const v = pct ?? 0;
  const color = pct === null ? "var(--muted)" : pct >= 90 ? "var(--good)" : pct >= 70 ? "var(--warn)" : "var(--bad)";
  return (
    <svg width="44" height="44" viewBox="0 0 44 44" role="img" aria-label={pct === null ? "no deliveries yet" : `${pct}% on time`}>
      <circle cx="22" cy="22" r={R} fill="none" stroke="var(--soft)" strokeWidth="5" />
      <circle cx="22" cy="22" r={R} fill="none" stroke={color} strokeWidth="5" strokeLinecap="round" strokeDasharray={`${(v / 100) * C} ${C}`} transform="rotate(-90 22 22)" />
      <text x="22" y="26" textAnchor="middle" fontSize="11" fontWeight="700" fill="var(--text)">
        {pct === null ? "–" : pct}
      </text>
    </svg>
  );
}

function Scorecard() {
  const { app, data, error } = useToolData<Data>("VendorScorecard");
  const [sort, setSort] = useState<keyof typeof SORTS>("spend");
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Scoring vendors…" />;
  const rows = [...data.vendors].sort((a, b) =>
    sort === "spend" ? b.spend - a.spend : sort === "onTime" ? (b.onTimePct ?? -1) - (a.onTimePct ?? -1) : GRADE_RANK[a.grade] - GRADE_RANK[b.grade],
  );

  return (
    <main className="sl">
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--ship)" }}><Icon.star size={16} /></span>
          <div>
            <span className="eyebrow">Vendor scorecard · last 180 days</span>
            <h1>{rows.length} vendors</h1>
          </div>
        </div>
        <div className="row" role="group" aria-label="Sort by">
          {(Object.keys(SORTS) as (keyof typeof SORTS)[]).map((k) => (
            <button key={k} aria-pressed={sort === k} onClick={() => setSort(k)}>
              {SORTS[k]}
            </button>
          ))}
        </div>
      </header>
      {rows.length === 0 && <Empty icon={<Icon.star />} title="No vendors yet" />}
      <section className="panel stage ship" aria-label="Vendors" hidden={rows.length === 0}>
      <h2>On-time delivery, last 180 days</h2>
      <ul className="vendors">
        {rows.map((v) => (
          <li key={v.vendor} className="vrow">
            <span className={`grade g-${v.grade}`} aria-label={`Grade ${v.grade}`}>{v.grade === "new" ? "•" : v.grade}</span>
            <span className="vmain">
              <strong>{v.vendor}</strong>
              <span className="muted small">
                {v.country} · {v.leadTimeDays}-day lead · {v.orders} PO{v.orders === 1 ? "" : "s"} · PKR {compact(v.spend)}
              </span>
              <span className="row small">
                {v.lateNow > 0 && <span className="pill bad">{v.lateNow} late now</span>}
                {v.open > 0 && <span className="pill">{v.open} open</span>}
                {v.avgDaysLate !== null && <span className="pill warn">late by {v.avgDaysLate}d on average</span>}
                {v.rejected > 0 && <span className="pill">{v.rejected} rejected</span>}
              </span>
              {v.notes && <span className="note small">“{v.notes}”</span>}
            </span>
            <Ring pct={v.onTimePct} />
            <button className="linkish" onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: `Show the open purchase orders from ${v.vendor} on the purchase board.` }] })}>
              Orders
            </button>
          </li>
        ))}
      </ul>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Scorecard />
  </StrictMode>,
);
