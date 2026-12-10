import { createRoot } from "react-dom/client";
import { myPlanSchema, type MyPlan } from "../src/widgets/contracts";
import { Card, DataTable, KpiCards } from "./lib";
import { Frame, StatusView } from "./shared/ui";
import { count, useToolResult } from "./shared/use-tool-result";

// The My plan widget (the self-serve billing extra), shown with get_my_plan. Plan, usage this
// month and the other plans. It has NO checkout, payment form or payment
// link (book lesson 20.15): a manager upgrades by asking in the chat, and the
// server's upgrade_plan opens Stripe's own page.

const FEATURE_LABELS: Record<string, string> = { purchasing: "Purchase orders with approval" };
const features = (list: string[]) => (list.length ? list.map((f) => FEATURE_LABELS[f] ?? f).join(", ") : "Stock tracking");

function Usage({ data }: { data: MyPlan }) {
  const u = data.usage;
  const share = Math.min(100, Math.round((u.used / u.limit) * 100));
  const tone = share >= 100 ? "over" : share >= 80 ? "near" : "ok";
  return (
    <>
      <KpiCards
        items={[
          { label: "Used", value: count(u.used) },
          { label: "Left", value: count(u.remaining) },
          { label: "Monthly units", value: count(u.limit) },
          { label: "Resets", value: u.resets_at.slice(0, 10) },
        ]}
      />
      <div className={`meter ${tone}`} role="meter" aria-label="Units used this month" aria-valuemin={0} aria-valuemax={u.limit} aria-valuenow={u.used}>
        <span style={{ width: `${share}%` }} />
      </div>
      <p className="muted">{share >= 100 ? "Limit reached: tools are paused until the reset date or an upgrade." : `${share}% of this month's units used.`}</p>
    </>
  );
}

function MyPlanView() {
  const { state, connectionError } = useToolResult<MyPlan>("My plan", myPlanSchema);
  if (state.status !== "ready") return <Frame title="My plan"><StatusView state={state} connectionError={connectionError} waiting="Reading your plan…" /></Frame>;
  const d = state.data;
  const status = d.plan.status === "active" ? "" : ` · ${d.plan.status === "past_due" ? "payment due" : "cancelled"}`;
  return (
    <Frame eyebrow="Billing" title={`${d.plan.name} plan`} subtitle={`${d.plan.price}${status} · ${features(d.plan.features)}`}>
      <div className="stack">
        <Card title={`Usage, ${d.usage.period}`}>
          <Usage data={d} />
        </Card>
        {d.plans.length > 0 ? (
          <Card title="Plans">
            <DataTable
              rows={d.plans}
              rowKey={(p) => p.plan_id}
              columns={[
                { header: "Plan", cell: (p) => (p.plan_id === d.plan.plan_id ? `${p.name} (yours)` : p.name) },
                { header: "Price", cell: (p) => p.price },
                { header: "Units a month", cell: (p) => count(p.monthly_units), numeric: true },
                { header: "Includes", cell: (p) => features(p.features) },
              ]}
            />
          </Card>
        ) : null}
      </div>
      {d.upgrade_hint ? <p className="notice">{d.upgrade_hint}</p> : null}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<MyPlanView />);
