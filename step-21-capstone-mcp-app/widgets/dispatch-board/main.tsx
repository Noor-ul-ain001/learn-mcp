// Dispatch board (show_dispatch_board, schedule_job). Har technician ki ek lane, din 8:00 se 20:00 (Pakistan), aur
// us par jobs ke blocks, rang SLA ke khatre se (theek / khatre mein / guzar gaya). Neeche jo jobs abhi kisi ko nahi
// diye, sab se jaldi SLA wale pehle. Din badalna tool dobara chalata hai. Booking model se hoti hai (sendMessage),
// kyunke double booking ka faisla database karta hai, widget nahi.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./board.css";
import { pkHour, pkTime } from "../shared/format";
import { textOf, useToolData } from "../shared/useToolData";
import { Empty, ErrorState, Icon, Loading } from "../shared/icons";

type Job = { jobNo: string; customer: string; area: string; product: string; quantity: number; technician: string | null; start: string | null; end: string | null; slaDue: string; status: string; slaRisk: string };
type Data = { day: string; technicians: { name: string; skill: string; jobs: Job[] }[]; unscheduled: Job[]; highlight: string | null };
const DAY_START = 8;
const DAY_END = 20;
const RISK_LABEL: Record<string, string> = { ok: "on track", at_risk: "SLA at risk", breached: "SLA breached", met: "SLA met", missed: "SLA missed" };
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function Board() {
  const { app, data, setData, error } = useToolData<Data>("DispatchBoard");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Loading the board…" />;
  const d = data;

  async function go(day: string) {
    if (!app) return;
    setBusy(true);
    try {
      const r = await app.callServerTool({ name: "show_dispatch_board", arguments: { date: day } });
      if (r.isError) throw new Error(textOf(r));
      setData(r.structuredContent as Data);
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Could not load that day.");
    } finally {
      setBusy(false);
    }
  }
  const pos = (iso: string) => ((Math.min(DAY_END, Math.max(DAY_START, pkHour(iso))) - DAY_START) / (DAY_END - DAY_START)) * 100;
  const hours = Array.from({ length: (DAY_END - DAY_START) / 2 + 1 }, (_, i) => DAY_START + i * 2);

  return (
    <main className={`sl${busy ? " loading" : ""}`}>
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--install)" }}><Icon.wrench size={16} /></span>
          <div>
            <span className="eyebrow">Dispatch board</span>
            <h1>{new Date(`${d.day}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" })}</h1>
          </div>
        </div>
        <div className="row">
          <button onClick={() => go(shift(d.day, -1))} disabled={busy} aria-label="Previous day">‹</button>
          <button onClick={() => go(shift(d.day, 1))} disabled={busy} aria-label="Next day">›</button>
        </div>
      </header>

      <section className="panel stage install" aria-label="Technician schedule">
        <div className="lanes">
          <div className="lane axis" aria-hidden="true">
            <span />
            <div className="track">
              {hours.map((h) => (
                <i key={h} style={{ left: `${((h - DAY_START) / (DAY_END - DAY_START)) * 100}%` }}>{h}:00</i>
              ))}
            </div>
          </div>
          {d.technicians.length === 0 && <Empty icon={<Icon.wrench />} title="No active technicians" hint="Add technicians to start scheduling installs." />}
          {d.technicians.map((t) => (
            <div className="lane" key={t.name}>
              <span className="who">
                <strong>{t.name}</strong>
                <span className="muted small">{t.skill}</span>
              </span>
              <div className="track" role="list" aria-label={`${t.name}: ${t.jobs.length} job(s)`}>
                {t.jobs.length === 0 && <span className="free small muted">free</span>}
                {t.jobs.map((j) => (
                  <div
                    key={j.jobNo}
                    role="listitem"
                    className={`block ${j.status === "done" ? "done" : j.slaRisk}${d.highlight === j.jobNo ? " hl" : ""}`}
                    style={{ left: `${pos(j.start!)}%`, width: `${Math.max(6, pos(j.end!) - pos(j.start!))}%` }}
                    title={`${j.jobNo} · ${j.customer} · ${j.area} · ${pkTime(j.start)}–${pkTime(j.end)} · ${RISK_LABEL[j.slaRisk] ?? j.slaRisk}`}
                  >
                    <strong>{j.jobNo}</strong> <span>{j.area}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="row small muted" style={{ marginTop: 6 }}>
          <span className="key ok" /> on track <span className="key at_risk" /> SLA at risk <span className="key breached" /> breached <span className="key done" /> done
        </div>
      </section>

      <section className="panel" aria-label="Unscheduled jobs">
        <h2>Waiting for a technician ({d.unscheduled.length})</h2>
        {d.unscheduled.length === 0 ? (
          <p className="good small">Every job has a technician.</p>
        ) : (
          <ul className="queue">
            {d.unscheduled.map((j) => (
              <li key={j.jobNo}>
                <span className={`pill ${j.slaRisk === "breached" ? "bad" : j.slaRisk === "at_risk" ? "warn" : ""}`}>{RISK_LABEL[j.slaRisk]}</span>
                <span className="grow">
                  <strong>{j.jobNo}</strong> {j.quantity} × {j.product} · {j.customer}, {j.area}
                  <div className="muted small">SLA due {pkTime(j.slaDue)}</div>
                </span>
                <button onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: `Schedule ${j.jobNo} with a free technician on ${d.day}.` }] })}>Schedule</button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {note && <p className="error small" role="alert">{note}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Board />
  </StrictMode>,
);
