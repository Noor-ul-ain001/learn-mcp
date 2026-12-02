// Step 19: SalesDashboard. show_sales_dashboard ka result: model ne user ki baat se view chuna, server ne sirf
// us view ke hisse bheje, aur yeh widget unhe ek "command deck" mein jodta hai. Har view ka apna layout
// (CSS grid areas, dashboard.css): overview mein trend hero, customers mein risk lane, products mein treemap,
// month close mein target gauge. Tabs wahi tool widget se dobara chalate hain (callServerTool). Kisi customer
// ya product par click chat mein ek naya sawal bhejta hai (sendMessage): UI se baat aage chalti hai.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "./dashboard.css";
import { fmtCount, fmtPkr, RankList } from "../shared/ui";
import { textOf, useToolData } from "../shared/useToolData";
import { Gauge, Hero, type Kpi, Panel, Podium, RiskLane, Ticker, Treemap } from "./deck";

type View = "overview" | "customers" | "products" | "month_close";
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

const TABS: { view: View; label: string; glyph: string }[] = [
  { view: "overview", label: "Overview", glyph: "◎" },
  { view: "customers", label: "Customers", glyph: "◐" },
  { view: "products", label: "Products", glyph: "▦" },
  { view: "month_close", label: "Month close", glyph: "◔" },
];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;

function SalesDashboard() {
  const { app, data, setData, args, error } = useToolData<Data, Args>("SalesDashboard");
  const [loading, setLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  // Step 20: pehle chhota (directory ki 500px inline hadd), baaqi panels "Show more" par.
  const [expanded, setExpanded] = useState(false);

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
  const revenue = d.kpis.find((k) => k.key === "revenue") ?? d.kpis[0];
  const rest = d.kpis.filter((k) => k !== revenue);
  const span = `${d.period.from} → ${d.period.to}`;

  return (
    <main className={`deck${loading ? " loading" : ""}${expanded ? " expanded" : ""}`} data-view={d.view} aria-busy={loading}>
      <header className="deck-head">
        <div className="deck-title">
          <span className="eyebrow">Stockroom · {span}</span>
          <h1>{d.title}</h1>
        </div>
        <nav className="rail" aria-label="Dashboard view">
          {TABS.map((t) => (
            <button key={t.view} aria-pressed={t.view === d.view} disabled={loading} onClick={() => switchView(t.view)}>
              <span aria-hidden="true">{t.glyph}</span> {t.label}
            </button>
          ))}
        </nav>
      </header>
      {actionError && <p className="error" role="alert">{actionError}</p>}
      {asked && <p className="muted" role="status">Asked: “{asked}”</p>}

      <div className="bento">
        <Hero kpi={revenue} format={fmtPkr} trend={d.trend?.map((t) => ({ label: monthLabel(t.month), value: t.revenue, extra: `${t.orders} orders` }))} />
        <Ticker kpis={rest} />

        {d.target !== undefined && (
          <Panel area="gauge" label="Monthly target">
            {d.target ? (
              <Gauge
                pct={d.target.pct}
                reached={d.target.reached}
                label={`${fmtPkr(d.target.revenue)} of ${fmtPkr(d.target.threshold)}`}
                sub={d.target.reached ? "Target reached" : `${fmtPkr(d.target.threshold - d.target.revenue)} to go`}
              />
            ) : (
              <p className="muted">No monthly target set. An admin can set one: “Set our monthly sales threshold to 500,000 PKR”.</p>
            )}
          </Panel>
        )}

        {d.categories && (
          <Panel area="tree" label="Where revenue comes from" aside={<span className="chip">{d.categories.length} categories</span>}>
            <Treemap slices={d.categories.map((c) => ({ label: c.category, value: c.revenue, share: c.share }))} format={fmtPkr} />
          </Panel>
        )}

        {d.topProducts && (
          <Panel area="prod" label="Top products">
            <Podium
              rows={d.topProducts.map((p) => ({ label: p.name, value: p.revenue, sub: `${fmtCount(p.units)} units` }))}
              format={fmtPkr}
              onPick={(name) => ask(`Show the orders that included ${name} in ${d.period.from} to ${d.period.to}.`)}
            />
          </Panel>
        )}

        {d.topCustomers && (
          <Panel area="cust" label="Top customers">
            <Podium
              rows={d.topCustomers.map((c) => ({ label: c.name, value: c.revenue, sub: `${fmtCount(c.orders)} orders` }))}
              format={fmtPkr}
              onPick={(name) => ask(`Show all orders from ${name}.`)}
            />
          </Panel>
        )}

        {d.slowProducts && (
          <Panel area="slow" label="Slowest sellers">
            <RankList sub="Products with the fewest units sold" rows={d.slowProducts.map((p) => ({ label: p.name, value: p.units }))} format={(n) => `${fmtCount(n)} units`} />
          </Panel>
        )}

        {d.atRisk && (
          <Panel area="risk" label="Customers drifting away" aside={<span className="chip">days since last order</span>}>
            <RiskLane rows={d.atRisk} onPlan={(c) => ask(`Show the last orders from ${c} and suggest how to win them back, using our sales policies.`)} />
          </Panel>
        )}
      </div>
      <button className="more" aria-expanded={expanded} onClick={() => setExpanded((x) => !x)}>
        {expanded ? "Show less" : "Show more details"}
      </button>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesDashboard />
  </StrictMode>,
);
