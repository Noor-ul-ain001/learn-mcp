// Purchase board (show_purchase_board). Kanban: har request/PO ek card apne stage ke column mein (approval → ordered →
// on the way → delayed → delivered). Delayed column laal, card par kitne din late. Card click = us ki screen ka sawal
// chat mein (request card ya shipment timeline). Columns tang screen par ek ke neeche ek.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/supply.css";
import "./board.css";
import { compact, money, pkTime } from "../shared/format";
import { Empty, ErrorState, Icon, Loading } from "../shared/icons";
import { useToolData } from "../shared/useToolData";

type Card = { ref: string; requestNo: string; vendor: string; department: string; total: number; status: string; waitingFor: string | null; eta: string | null; daysLate: number; since: string };
type Cols = "approval" | "ordered" | "on_the_way" | "delayed" | "delivered" | "closed";
type Data = { columns: Record<Cols, Card[]>; totals: { approval: number; inFlight: number } };

const COLS: { key: Cols; label: string; tone: string }[] = [
  { key: "approval", label: "Awaiting approval", tone: "buy" },
  { key: "ordered", label: "Ordered", tone: "ship" },
  { key: "on_the_way", label: "On the way", tone: "ship" },
  { key: "delayed", label: "Delayed", tone: "bad" },
  { key: "delivered", label: "Delivered (30d)", tone: "good" },
];

function Board() {
  const { app, data, error } = useToolData<Data>("PurchaseBoard");
  if (error) return <ErrorState message={error} />;
  if (!data) return <Loading label="Loading the board…" />;
  const c = data.columns;
  const total = COLS.reduce((s, x) => s + c[x.key].length, 0);
  const open = (card: Card) =>
    app?.sendMessage({ role: "user", content: [{ type: "text", text: card.ref.startsWith("PO-") ? `Track the shipment for ${card.ref}.` : `Show purchase request ${card.ref}.` }] });

  return (
    <main className="sl">
      <header className="head">
        <div className="title-row">
          <span className="badge-icon" style={{ ["--accent-c" as string]: "var(--buy)" }}><Icon.cart size={16} /></span>
          <div>
            <span className="eyebrow">Purchase board</span>
            <h1>
              {total} active · {money(data.totals.inFlight)} in flight
            </h1>
          </div>
        </div>
        {c.closed.length > 0 && <span className="pill">{c.closed.length} closed in 30 days</span>}
      </header>
      {total === 0 ? (
        <Empty icon={<Icon.cart />} title="No purchases yet" hint="Ask: what should we reorder?" />
      ) : (
        <div className="kanban">
          {COLS.map((col) => (
            <section key={col.key} className={`lane-col tone-${col.tone}`} aria-label={`${col.label}: ${c[col.key].length}`}>
              <header>
                <span>{col.label}</span>
                <span className="pill">{c[col.key].length}</span>
              </header>
              {c[col.key].map((card) => (
                <button key={card.ref} className="kcard" onClick={() => open(card)} title={`Open ${card.ref}`}>
                  <span className="row">
                    <strong>{card.ref}</strong>
                    <span className="spacer" />
                    <span className="mono small">{compact(card.total)}</span>
                  </span>
                  <span className="small">{card.vendor}</span>
                  <span className="muted small">{card.department}</span>
                  {card.waitingFor && <span className="pill info">needs {card.waitingFor}</span>}
                  {card.daysLate > 0 && <span className="pill bad">{card.daysLate}d late</span>}
                  {card.eta && col.key !== "delivered" && <span className="muted small">ETA {card.eta}</span>}
                  {col.key === "delivered" && <span className="muted small">{pkTime(card.since)}</span>}
                </button>
              ))}
            </section>
          ))}
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Board />
  </StrictMode>,
);
