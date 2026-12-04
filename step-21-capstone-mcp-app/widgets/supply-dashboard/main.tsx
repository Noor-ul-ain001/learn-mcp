// Supply dashboard (show_supply_dashboard). Poori chain ek "loop" ki tarah: Buy → Ship → Stock → Install, har stage
// ka ek column apne rang mein, bara number aur kya dhyan maangta hai. Neeche department budgets aur fori kaam
// (SLA khatre wale jobs, kam stock). Kisi bhi cheez par click us screen ka sawal chat mein bhejta hai.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./dash.css";
import { label, money, pkTime } from "../shared/format";
import { useToolData } from "../shared/useToolData";
import { ErrorState, Icon, Loading, RunwayPill, type Runway } from "../shared/icons";

type Data = {
  budgets: { department: string; budget: number; spent: number; remaining: number }[];
  spentThisMonth: number;
  budgetThisMonth: number;
  approvals: { waiting: number; manager: number; finance: number };
  shipments: { open: number; late: number; pipeline: { status: string; count: number }[] };
  jobs: { open: number; scheduled: number; atRisk: number; breached: number; slaMetPct: number | null; urgent: { jobNo: string; area: string; slaRisk: string; slaDue: string; technician: string | null }[] };
  lowStock: { name: string; sku: string; available: number; reorderPoint: number; onOrder: number }[];
  runningOut: { sku: string; name: string; daysOfCover: number | null; stockoutDate: string | null; runway: Runway; leadTimeDays: number | null }[];
};

function Dashboard() {
  const { app, data, error } = useToolData<Data>("SupplyDashboard");
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Building the overview…" />;
  const d = data;
  const ask = (text: string) => app?.sendMessage({ role: "user", content: [{ type: "text", text }] });
  const spentPct = Math.round((d.spentThisMonth / Math.max(1, d.budgetThisMonth)) * 100);

  return (
    <main className="sl">
      <header className="head">
        <div>
          <span className="eyebrow">SupplyLoop · this month</span>
          <h1>Supply chain overview</h1>
        </div>
        <div className="row">
          <button onClick={() => ask("Show our spend analytics for the last 6 months.")}>
            <Icon.chart size={14} /> Spend
          </button>
          <button onClick={() => ask("Show the vendor scorecard.")}>
            <Icon.star size={14} /> Vendors
          </button>
        </div>
      </header>

      <section className="loop" aria-label="Pipeline">
        <button className="col stage buy" onClick={() => ask("Show the purchase board.")}>
          <span className="eyebrow row"><Icon.cart size={14} /> 1 · Buy</span>
          <span className="big">{d.approvals.waiting}</span>
          <span className="small">waiting approval</span>
          <span className="muted small">
            {d.approvals.manager} manager · {d.approvals.finance} finance
          </span>
        </button>
        <button className="col stage ship" onClick={() => ask("Show the purchase board and which shipments are late.")}>
          <span className="eyebrow row"><Icon.ship size={14} /> 2 · Ship</span>
          <span className="big">{d.shipments.open}</span>
          <span className="small">in the pipe</span>
          <span className={d.shipments.late ? "pill bad" : "pill good"}>{d.shipments.late} late</span>
        </button>
        <button className="col stage stock" onClick={() => ask("What should we reorder? Plan it by vendor.")}>
          <span className="eyebrow row"><Icon.box size={14} /> 3 · Stock</span>
          <span className="big">{d.lowStock.length}</span>
          <span className="small">items low</span>
          <span className="muted small">{d.lowStock[0]?.name ?? "all healthy"}</span>
          {d.runningOut.some((r) => r.runway === "critical") && <span className="pill warn">{d.runningOut.filter((r) => r.runway === "critical").length} critical</span>}
        </button>
        <button className="col stage install" onClick={() => ask("Show today's dispatch board.")}>
          <span className="eyebrow row"><Icon.wrench size={14} /> 4 · Install</span>
          <span className="big">{d.jobs.open + d.jobs.scheduled}</span>
          <span className="small">jobs open</span>
          <span className={d.jobs.breached ? "pill bad" : d.jobs.atRisk ? "pill warn" : "pill good"}>
            {d.jobs.breached ? `${d.jobs.breached} past SLA` : d.jobs.atRisk ? `${d.jobs.atRisk} at risk` : d.jobs.slaMetPct === null ? "on track" : `${d.jobs.slaMetPct}% SLA met`}
          </span>
        </button>
      </section>

      <section className="panel" aria-label="Shipment stages">
        <div className="pipe">
          {d.shipments.pipeline.map((p) => (
            <span key={p.status} className={`seg ${p.status}`} style={{ flexGrow: Math.max(p.count, 0.25) }}>
              {label(p.status)} <strong className="mono">{p.count}</strong>
            </span>
          ))}
        </div>
      </section>

      {d.runningOut.length > 0 && (
        <section className="panel stage stock" aria-label="Running out soonest">
          <h2 className="row">
            <Icon.hourglass size={14} /> Running out soonest <span className="muted small">(forecast from the last 90 days of installs)</span>
          </h2>
          <div className="runout">
            {d.runningOut.map((r) => (
              <button key={r.sku} className="runout-item" onClick={() => ask(`What should we reorder? ${r.name} runs out around ${r.stockoutDate}.`)}>
                <span className="small"><strong>{r.name}</strong></span>
                <span className="row small">
                  <RunwayPill days={r.daysOfCover} runway={r.runway} date={r.stockoutDate} lead={r.leadTimeDays} />
                  <span className="muted mono">{r.stockoutDate}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="split">
        <section className="panel" aria-label="Budgets">
          <h2>
            Budgets · {money(d.spentThisMonth)} of {money(d.budgetThisMonth)} ({spentPct}%)
          </h2>
          {d.budgets.map((b) => {
            const pct = (b.spent / Math.max(1, b.budget)) * 100;
            return (
              <div key={b.department} className="budget">
                <div className="row small">
                  <strong>{b.department}</strong>
                  <span className="spacer" />
                  <span className="mono">{money(b.remaining)} left</span>
                </div>
                <div className="meter">
                  <span style={{ width: `${Math.min(100, pct)}%`, background: pct > 90 ? "var(--bad)" : pct > 70 ? "var(--warn)" : "var(--buy)" }} />
                </div>
              </div>
            );
          })}
        </section>
        <section className="panel" aria-label="Needs attention">
          <h2>Needs attention</h2>
          <ul className="attn">
            {d.jobs.urgent.map((j) => (
              <li key={j.jobNo}>
                <span className={`pill ${j.slaRisk === "breached" ? "bad" : "warn"}`}>{j.slaRisk === "breached" ? "past SLA" : "at risk"}</span>
                <button className="linkish" onClick={() => ask(`Show the dispatch board and help me fix ${j.jobNo}.`)}>
                  {j.jobNo} · {j.area}
                </button>
                <span className="muted small">due {pkTime(j.slaDue)}</span>
              </li>
            ))}
            {d.lowStock.slice(0, 4).map((s) => (
              <li key={s.sku}>
                <span className="pill bad">low</span>
                <button className="linkish" onClick={() => ask(`Raise a purchase request to restock ${s.name}.`)}>
                  {s.name}
                </button>
                <span className="muted small mono">
                  {s.available} avail · {s.onOrder} coming
                </span>
              </li>
            ))}
            {d.jobs.urgent.length === 0 && d.lowStock.length === 0 && <li className="good small">Nothing urgent. 👌</li>}
          </ul>
        </section>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
