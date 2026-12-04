// Reorder planner (suggest_reorders). Kam stock vendor-war groups mein; har group ek card: lines (miqdaar badli ja sakti
// hai), total, aur department chunne ka dropdown jis mein us ka bacha hua budget dikhta hai. "Raise request" seedha
// raise_purchase_request chalata hai (callServerTool): server qeemat catalog se leta hai, approval chain aur budget wahi
// check karta hai. Widget sirf user ki click se likhta hai, kabhi khud nahi.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./planner.css";
import { money } from "../shared/format";
import { Empty, ErrorState, Icon, Loading, RunwayPill, type Runway } from "../shared/icons";
import { textOf, useToolData } from "../shared/useToolData";

type Line = {
  sku: string;
  name: string;
  available: number;
  onOrder: number;
  requested: number;
  reorderPoint: number;
  target: number;
  quantity: number;
  unitCost: number;
  amount: number;
  dailyUsage: number;
  daysOfCover: number | null;
  stockoutDate: string | null;
  runway: Runway;
  why: "below_reorder_point" | "forecast";
};
type Group = { vendor: string | null; leadTimeDays: number | null; lines: Line[]; total: number };
type Data = { groups: Group[]; departments: { department: string; budget: number; spent: number; remaining: number }[]; total: number };
type Raised = { requestNo: string; total: number; status: string };

function GroupCard({ g, departments, onRaise }: { g: Group; departments: Data["departments"]; onRaise: (dept: string, lines: { product: string; quantity: number }[]) => Promise<Raised> }) {
  const [qty, setQty] = useState<Record<string, number>>(Object.fromEntries(g.lines.map((l) => [l.sku, l.quantity])));
  const [dept, setDept] = useState(departments[0]?.department ?? "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const total = g.lines.reduce((s, l) => s + (qty[l.sku] ?? 0) * l.unitCost, 0);
  const d = departments.find((x) => x.department === dept);
  const over = d ? total > d.remaining : false;

  async function raise() {
    setBusy(true);
    setResult(null);
    try {
      const lines = g.lines.filter((l) => (qty[l.sku] ?? 0) > 0).map((l) => ({ product: l.sku, quantity: qty[l.sku] }));
      const r = await onRaise(dept, lines);
      setResult({ ok: true, text: `${r.requestNo} raised for ${money(r.total)}: waiting for approval.` });
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error && e.message ? e.message : "Could not raise the request." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`panel stage stock group${result?.ok ? " done" : ""}`} aria-label={g.vendor ?? "No preferred vendor"}>
      <div className="panel-head">
        <h2>{g.vendor ?? "No preferred vendor"}</h2>
        {g.leadTimeDays !== null && (
          <span className="pill">
            <Icon.clock size={12} /> {g.leadTimeDays}-day lead
          </span>
        )}
        <span className="spacer" />
        <strong className="mono">{money(total)}</strong>
      </div>
      <table className="tight">
        <tbody>
          {g.lines.map((l) => (
            <tr key={l.sku}>
              <td>
                <div className="row" style={{ gap: 6 }}>
                  <strong>{l.name}</strong>
                  <RunwayPill days={l.daysOfCover} runway={l.runway} date={l.stockoutDate} lead={g.leadTimeDays} />
                  {l.why === "forecast" && <span className="pill info" title="Above its reorder point, but at the current rate it runs out before this vendor can deliver.">forecast</span>}
                </div>
                <div className="muted small">
                  {l.available} available · {l.onOrder} on order{l.requested ? ` · ${l.requested} requested` : ""} · reorder at {l.reorderPoint} · target {l.target}
                  {l.dailyUsage > 0 && ` · uses ~${l.dailyUsage}/day`}
                </div>
              </td>
              <td className="num" style={{ width: 96 }}>
                <input
                  type="number"
                  min={0}
                  max={100000}
                  value={qty[l.sku]}
                  aria-label={`Quantity of ${l.name}`}
                  disabled={busy || !!result?.ok}
                  onChange={(e) => setQty({ ...qty, [l.sku]: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                  style={{ width: 80, textAlign: "right" }}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {g.vendor ? (
        result?.ok ? (
          <p className="good small" role="status">✓ {result.text}</p>
        ) : (
          <div className="row">
            <label className="small">
              Paid by{" "}
              <select value={dept} onChange={(e) => setDept(e.target.value)} disabled={busy}>
                {departments.map((x) => (
                  <option key={x.department} value={x.department}>
                    {x.department} ({money(x.remaining)} left)
                  </option>
                ))}
              </select>
            </label>
            <span className="spacer" />
            <button className="primary" disabled={busy || total === 0 || !dept} onClick={raise}>
              {busy ? "Raising…" : "Raise request"}
            </button>
          </div>
        )
      ) : (
        <p className="muted small">These products have no preferred vendor. Ask in the chat which vendor to use.</p>
      )}
      {over && !result?.ok && <p className="warn-text small">Over {dept}'s remaining budget: it will be refused when ordered unless the budget allows.</p>}
      {result && !result.ok && <p className="error small" role="alert">{result.text}</p>}
    </section>
  );
}

function Planner() {
  const { app, data, error } = useToolData<Data>("ReorderPlanner");
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Working out what to reorder…" />;

  async function onRaise(department: string, vendor: string, lines: { product: string; quantity: number }[]): Promise<Raised> {
    if (!app) throw new Error("Not connected.");
    const r = await app.callServerTool({ name: "raise_purchase_request", arguments: { department, vendor, lines, note: "From the reorder planner" } });
    if (r.isError) throw new Error(textOf(r));
    return r.structuredContent as Raised;
  }

  const lines = data.groups.flatMap((g) => g.lines);
  const critical = lines.filter((l) => l.runway === "critical").length;
  const forecastOnly = lines.filter((l) => l.why === "forecast").length;
  return (
    <main className="sl">
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--stock)" }}><Icon.cart size={16} /></span>
          <div>
            <span className="eyebrow">Reorder plan</span>
            <h1>
              {data.groups.length} vendor{data.groups.length === 1 ? "" : "s"} · {money(data.total)}
            </h1>
          </div>
        </div>
        <div className="row">
          {critical > 0 && <span className="pill bad">{critical} critical</span>}
          {forecastOnly > 0 && <span className="pill info">{forecastOnly} from forecast</span>}
          <span className="pill">{lines.length} products</span>
        </div>
      </header>
      {data.groups.length === 0 && <Empty icon={<Icon.box />} title="Nothing to reorder" hint="Every product is above its reorder point, counting what's already on order." />}
      {data.groups.map((g) => (
        <GroupCard key={g.vendor ?? "-"} g={g} departments={data.departments} onRaise={(d, lines) => onRaise(d, g.vendor!, lines)} />
      ))}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Planner />
  </StrictMode>,
);
