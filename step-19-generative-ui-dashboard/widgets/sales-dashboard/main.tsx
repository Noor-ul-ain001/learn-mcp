// Step 19: SalesDashboard. show_sales_dashboard ka result: model ne user ki baat se view chuna, server ne sirf
// us view ke hisse bheje, aur yeh widget unhi ko library ke components (KPI, area chart, donut, ranking, ring)
// se jodta hai. Tabs wahi tool widget se dobara chalate hain (callServerTool). Kisi customer ya product par
// click chat mein ek naya sawal bhejta hai (sendMessage): UI se baat aage chalti hai.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "./dashboard.css";
import { AreaChart, Card, Donut, fmtCompact, fmtCount, fmtPkr, KpiCard, ProgressRing, RankList } from "../shared/ui";
import { textOf, useToolData } from "../shared/useToolData";

type View = "overview" | "customers" | "products" | "month_close";
type Kpi = { key: string; label: string; value: number; unit: "PKR" | "count"; previous: number | null; deltaPct: number | null };
type Data = {
  view: View;
  title: string;
  period: { from: string; to: string; previousFrom: string; previousTo: string };
  kpis: Kpi[];
  trend?: { month: string; revenue: number; orders: number }[];
  categories?: { category: string; revenue: number; share: number }[];
  topProducts?: { name: string; revenue: number; units: number }[];
  topCustomers?: { name: string; revenue: number; orders: number }[];
  atRisk?: { customer: string; lastOrder: string; daysSince: number; lifetimeRevenue: number }[];
  slowProducts?: { name: string; units: number }[];
  target?: { threshold: number; revenue: number; pct: number; reached: boolean } | null;
};
type Args = { view?: View; from?: string; to?: string; month?: string };

const TABS: { view: View; label: string }[] = [
  { view: "overview", label: "Overview" },
  { view: "customers", label: "Customers" },
  { view: "products", label: "Products" },
  { view: "month_close", label: "Month close" },
];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;
const fmt = (k: Kpi, v: number) => (k.unit === "PKR" ? fmtPkr(v) : fmtCount(v));

function SalesDashboard() {
  const { app, data, setData, args, error } = useToolData<Data, Args>("SalesDashboard");
  const [loading, setLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Building your dashboard…</p>;

  async function switchView(view: View) {
    if (!app || !data || view === data.view) return;
    setLoading(true);
    setActionError(null);
    try {
      // Period wahi rakho jo model ne chuna tha; month_close apna mahina leta hai.
      const extra = view === "month_close" ? { month: args?.month } : { from: args?.from, to: args?.to };
      const result = await app.callServerTool({ name: "show_sales_dashboard", arguments: { view, ...extra } });
      if (result.isError) throw new Error(textOf(result));
      setData(result.structuredContent as Data);
    } catch (e) {
      setActionError(e instanceof Error && e.message ? e.message : "Could not load that view.");
    } finally {
      setLoading(false);
    }
  }

  /** UI se chat: user ki taraf se agla sawal. Host mana kare to sirf ek chhota note. */
  async function ask(text: string) {
    if (!app) return;
    setActionError(null);
    try {
      const r = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      if (r.isError) throw new Error();
      setAsked(text);
    } catch {
      setActionError("This client couldn't send the follow-up. Ask it in the chat instead.");
    }
  }

  const d = data;
  const revenue = d.kpis.find((k) => k.key === "revenue");
  return (
    <main className={`dash${loading ? " loading" : ""}`}>
      <div className="dash-head">
        <div>
          <h1>{d.title}</h1>
          <span className="chip">
            {d.period.from} → {d.period.to}
          </span>
        </div>
        <span className="spacer" />
        <div className="tabs" role="group" aria-label="Dashboard view">
          {TABS.map((t) => (
            <button key={t.view} aria-pressed={t.view === d.view} disabled={loading} onClick={() => switchView(t.view)}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      {actionError && <p className="error" role="alert">{actionError}</p>}
      {asked && <p className="muted" role="status">Asked: “{asked}”</p>}

      <div className="kpis">
        {d.kpis.map((k) => (
          <KpiCard key={k.key} label={k.label} value={fmt(k, k.value)} deltaPct={k.deltaPct} previous={k.previous === null ? undefined : `${fmt(k, k.previous)} before`} />
        ))}
      </div>

      <div className="grid2">
        {d.trend && (
          <Card title="Revenue by month" wide aside={<span className="chip">{d.trend.length} months</span>}>
            <AreaChart points={d.trend.map((t) => ({ label: monthLabel(t.month), value: t.revenue, extra: `${t.orders} orders` }))} format={fmtPkr} />
          </Card>
        )}

        {d.target !== undefined && (
          <Card title="Monthly target">
            {d.target ? (
              <ProgressRing
                pct={d.target.pct}
                label={`${fmtPkr(d.target.revenue)} of ${fmtPkr(d.target.threshold)}`}
                sub={d.target.reached ? "Target reached" : `${fmtPkr(d.target.threshold - d.target.revenue)} to go`}
              />
            ) : (
              <p className="muted">No monthly target set. An admin can set one: “Set our monthly sales threshold to 500,000 PKR”.</p>
            )}
          </Card>
        )}

        {d.categories && (
          <Card title="Revenue share by category">
            <Donut
              slices={d.categories.map((c) => ({ label: c.category, value: c.revenue, share: c.share }))}
              centerLabel="revenue"
              centerValue={revenue ? fmtCompact(revenue.value) : ""}
            />
          </Card>
        )}

        {d.topProducts && (
          <Card title="Top products">
            <RankList
              sub="Top products by revenue"
              rows={d.topProducts.map((p) => ({ label: p.name, value: p.revenue, sub: `${fmtCount(p.units)} units` }))}
              format={fmtPkr}
              onPick={(name) => ask(`Show the orders that included ${name} in ${d.period.from} to ${d.period.to}.`)}
            />
          </Card>
        )}

        {d.topCustomers && (
          <Card title="Top customers">
            <RankList
              sub="Top customers by revenue"
              rows={d.topCustomers.map((c) => ({ label: c.name, value: c.revenue, sub: `${fmtCount(c.orders)} orders` }))}
              format={fmtPkr}
              onPick={(name) => ask(`Show all orders from ${name}.`)}
            />
          </Card>
        )}

        {d.slowProducts && (
          <Card title="Slowest sellers">
            <RankList sub="Products with the fewest units sold" rows={d.slowProducts.map((p) => ({ label: p.name, value: p.units }))} format={(n) => `${fmtCount(n)} units`} />
          </Card>
        )}

        {d.atRisk && (
          <Card title="Customers at risk" wide aside={<span className="chip">no order for 45+ days</span>}>
            {d.atRisk.length === 0 ? (
              <p className="good">Every customer has ordered in the last 45 days.</p>
            ) : (
              <div className="risk">
                {d.atRisk.map((c) => (
                  <div className="risk-card" key={c.customer}>
                    <span className="risk-name">{c.customer}</span>
                    <span className={`badge ${c.daysSince >= 90 ? "bad" : "warn"}`}>{c.daysSince} days</span>
                    <span className="muted" style={{ fontSize: 12 }}>
                      Last order {c.lastOrder} · {fmtPkr(c.lifetimeRevenue)} lifetime
                    </span>
                    <button onClick={() => ask(`Show the last orders from ${c.customer} and suggest how to win them back, using our sales policies.`)}>Plan a win-back</button>
                  </div>
                ))}
              </div>
            )}
          </Card>
        )}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesDashboard />
  </StrictMode>,
);
