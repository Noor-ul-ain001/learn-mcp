// Step 20: PlanUsage widget (get_my_plan). Plan, is mahine ki usage, aur teen plans ka muqabla.
// Is mein KOI checkout nahi: admin ke "Upgrade" button sirf app.openLink se Stripe Checkout ka link browser mein
// kholte hain (book lesson 20.15: paid-plan check server par, aur koi screen checkout nahi rakhti). Card details kabhi
// is iframe mein nahi aatin. Plan tabhi badalta hai jab Stripe ka webhook kehta hai; "Refresh" get_my_plan dobara chalata hai.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "./plan.css";
import { fmtCount } from "../shared/ui";
import { textOf, useToolData } from "../shared/useToolData";

type PlanId = "free" | "pro" | "team";
type Data = {
  plan: PlanId;
  planName: string;
  status: "active" | "past_due" | "canceled";
  period: string;
  used: number;
  limit: number;
  remaining: number;
  resetsOn: string;
  background: boolean;
  isAdmin: boolean;
  costs: Record<string, number>;
  plans: { planId: PlanId; name: string; monthlyCalls: number; background: boolean; priceUsd: number; current: boolean }[];
  upgrades: { planId: PlanId; url: string }[];
};

function PlanUsage() {
  const { app, data, setData, error } = useToolData<Data>("PlanUsage");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading your plan…</p>;
  const d = data;
  const pct = Math.min(100, Math.round((d.used / Math.max(1, d.limit)) * 100));
  const level = pct >= 90 ? "bad" : pct >= 70 ? "warn" : "ok";

  async function refresh() {
    if (!app) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await app.callServerTool({ name: "get_my_plan", arguments: {} });
      if (r.isError) throw new Error(textOf(r));
      setData(r.structuredContent as Data);
    } catch (e) {
      setNote(e instanceof Error && e.message ? e.message : "Could not refresh.");
    } finally {
      setBusy(false);
    }
  }

  async function upgrade(url: string) {
    if (!app) return;
    // Sirf link kholna: payment Stripe ke page par, is widget ke bahar.
    const r = await app.openLink({ url }).catch(() => ({ isError: true }));
    setNote(r.isError ? "This client couldn't open the link. Ask in the chat: “upgrade our plan”." : "Stripe Checkout opened in your browser. Come back and press Refresh after paying.");
  }

  return (
    <main className="plan">
      <header className="plan-head">
        <div>
          <span className="eyebrow">Your plan</span>
          <h1>
            {d.planName}
            {d.status !== "active" && <span className={`tag ${d.status}`}>{d.status.replace("_", " ")}</span>}
          </h1>
        </div>
        <button onClick={refresh} disabled={busy}>
          {busy ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      <section className="meter" aria-label="Usage this month">
        <div className="meter-row">
          <span className="meter-num">{fmtCount(d.used)}</span>
          <span className="muted">of {fmtCount(d.limit)} tool calls in {d.period}</span>
        </div>
        <div className="track" role="progressbar" aria-valuemin={0} aria-valuemax={d.limit} aria-valuenow={d.used} aria-label={`${pct}% used`}>
          <span className={`fill ${level}`} style={{ width: `${pct}%` }} />
        </div>
        <div className="muted small">
          {fmtCount(d.remaining)} left · resets {d.resetsOn} · reports cost {d.costs.report_per_month ?? 25} per month covered, imports {d.costs.bulk_import_orders ?? 10}, everything else 1
        </div>
      </section>

      <section className="tiers" aria-label="Plans">
        {d.plans.map((p) => {
          const up = d.upgrades.find((u) => u.planId === p.planId);
          return (
            <div key={p.planId} className={`tier${p.current ? " current" : ""}`}>
              <div className="tier-name">{p.name}</div>
              <div className="tier-price">
                {p.priceUsd === 0 ? "Free" : `$${p.priceUsd}`}
                {p.priceUsd > 0 && <span className="muted small"> /month</span>}
              </div>
              <ul>
                <li>{fmtCount(p.monthlyCalls)} tool calls a month</li>
                <li className={p.background ? "" : "muted"}>{p.background ? "Background imports and reports" : "No background imports or reports"}</li>
              </ul>
              {p.current ? (
                <span className="chip">Current plan</span>
              ) : up ? (
                <button className="primary" onClick={() => upgrade(up.url)}>
                  Upgrade on Stripe ↗
                </button>
              ) : null}
            </div>
          );
        })}
      </section>
      {!d.isAdmin && d.plan !== "team" && <p className="muted small">Only a company admin can upgrade.</p>}
      {note && (
        <p className="muted small" role="status">
          {note}
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsage />
  </StrictMode>,
);
