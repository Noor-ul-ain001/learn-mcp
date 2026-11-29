// OrdersTable: list_orders ka result table mein. "Load more" agla page widget se hi mangwata hai
// (callServerTool -> host -> hamara server), model ke baghair. Server har call par company dobara token se leta hai.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { pkr, textOf, useToolData } from "../shared/useToolData";

type Order = { orderNo: string; orderDate: string; customer: string; lines: number; units: number; total: number };
type Data = { orders: Order[]; nextCursor?: string };

function OrdersTable() {
  const { app, data, setData, args, error } = useToolData<Data>("OrdersTable");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading orders…</p>;

  const { orders, nextCursor } = data;
  const pageTotal = orders.reduce((s, o) => s + o.total, 0);
  const filters = Object.entries(args ?? {})
    .filter(([k, v]) => v !== undefined && k !== "limit" && k !== "cursor")
    .map(([k, v]) => `${k}: ${String(v)}`);

  async function loadMore() {
    if (!app || !nextCursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      // Wahi filters jo model ne diye the, aur agla cursor.
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...(args ?? {}), cursor: nextCursor } });
      if (result.isError) throw new Error(textOf(result));
      const next = result.structuredContent as Data;
      setData({ orders: [...orders, ...next.orders], nextCursor: next.nextCursor });
    } catch (e) {
      setLoadError(e instanceof Error && e.message ? e.message : "Could not load more orders.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main>
      <h1>Orders</h1>
      <p className="sub">
        {orders.length} order{orders.length === 1 ? "" : "s"}, newest first
        {filters.length ? ` · ${filters.join(" · ")}` : ""}
      </p>
      {orders.length === 0 ? (
        <p className="muted">No orders match these filters.</p>
      ) : (
        <div className="scroll">
          <table aria-label="Orders">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.orderNo}>
                  <td>{o.orderNo}</td>
                  <td className="num">{o.orderDate}</td>
                  <td>{o.customer}</td>
                  <td className="num">{o.lines}</td>
                  <td className="num">{o.units}</td>
                  <td className="num">{pkr(o.total)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={5}>Shown total</td>
                <td className="num">{pkr(pageTotal)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <div className="row mt">
        {loadError && <span className="error" role="alert">{loadError}</span>}
        <span className="spacer" />
        {nextCursor ? (
          <button onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : (
          orders.length > 0 && <span className="muted">All matching orders shown.</span>
        )}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
