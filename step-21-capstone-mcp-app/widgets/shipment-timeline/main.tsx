// Shipment timeline (track_shipment, update_shipment). Upar ek "route" track: ordered → in transit → customs →
// delivered, current stage roshan, delayed ho to laal jhanda. Neeche har milestone (waqt, jagah, note) ek log mein.
// Notes vendor/staff ka likha untrusted text hai: sirf text ki tarah dikhte hain, kabhi HTML nahi (React escape karta hai).
import { StrictMode, type JSX } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./timeline.css";
import { label, pkTime } from "../shared/format";
import { useToolData } from "../shared/useToolData";
import { ErrorState, Icon, Loading } from "../shared/icons";

type Status = "ordered" | "in_transit" | "customs" | "delayed" | "delivered";
type Data = {
  poNo: string;
  requestNo: string;
  vendor: string;
  carrier: string | null;
  containerNo: string | null;
  eta: string;
  status: Status;
  daysLate: number;
  lines: { product: string; quantity: number }[];
  updates: { seq: number; status: Status; location: string | null; note: string | null; at: string }[];
};
const STAGES: Status[] = ["ordered", "in_transit", "customs", "delivered"];
const ICON: Record<Status, (p: { size?: number }) => JSX.Element> = { ordered: Icon.doc, in_transit: Icon.ship, customs: Icon.customs, delayed: Icon.warning, delivered: Icon.box };

function Timeline() {
  const { app, data, error } = useToolData<Data>("ShipmentTimeline");
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Finding the shipment…" />;
  const d = data;
  // Delayed ka matlab: aakhri asal stage par ruka hua (delay se pehle wali update).
  const lastReal = [...d.updates].reverse().find((u) => u.status !== "delayed")?.status ?? "ordered";
  const at = STAGES.indexOf(d.status === "delayed" ? lastReal : d.status);
  const statusPill = d.status === "delivered" ? "good" : d.status === "delayed" || d.daysLate > 0 ? "bad" : "info";

  return (
    <main className="sl">
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--ship)" }}><Icon.ship size={16} /></span>
          <div>
            <span className="eyebrow">
              Shipment · {d.requestNo} · {d.vendor}
            </span>
            <h1>
              {d.poNo} <span className={`pill ${statusPill}`}>{label(d.status)}</span>
              {d.daysLate > 0 && <span className="pill bad">{d.daysLate}d late</span>}
            </h1>
            <div className="muted small">
              {d.carrier ?? "Carrier not set"}
              {d.containerNo && ` · ${d.containerNo}`}
            </div>
          </div>
        </div>
        <div style={{ textAlign: "right" }}>
          <span className="eyebrow">ETA</span>
          <div className="big">{d.eta}</div>
        </div>
      </header>

      <section className="panel stage ship" aria-label={`Route: at ${label(d.status)}`}>
        <ol className="route">
          {STAGES.map((s, i) => (
            <li key={s} className={i < at ? "past" : i === at ? (d.status === "delayed" ? "now delayed" : "now") : "next"}>
              <span className="stop" aria-hidden="true">{(i === at && d.status === "delayed" ? ICON.delayed : ICON[s])({ size: 20 })}</span>
              <span className="small">{label(s)}</span>
            </li>
          ))}
        </ol>
      </section>

      <div className="split">
        <section className="panel" aria-label="Milestones">
          <h2>Milestones</h2>
          <ul className="log">
            {[...d.updates].reverse().map((u) => (
              <li key={u.seq} className={u.status}>
                <span className="mono small muted">{pkTime(u.at)}</span>
                <span>
                  <strong>{label(u.status)}</strong>
                  {u.location && ` · ${u.location}`}
                  {u.note && <div className="muted small">“{u.note}”</div>}
                </span>
              </li>
            ))}
          </ul>
        </section>
        <section className="panel" aria-label="Contents">
          <h2>On board</h2>
          <ul className="small" style={{ margin: 0, paddingLeft: 16 }}>
            {d.lines.map((l) => (
              <li key={l.product}>
                {l.quantity} × {l.product}
              </li>
            ))}
          </ul>
          {d.status !== "delivered" && (
            <div className="actions" style={{ marginTop: 10 }}>
              <button onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: `Which installation jobs are waiting on ${d.poNo}? Show the dispatch board.` }] })}>Who's waiting on this?</button>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Timeline />
  </StrictMode>,
);
