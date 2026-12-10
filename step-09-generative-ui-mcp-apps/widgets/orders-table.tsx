import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { orderListSchema, type OrderList, type OrderSummary } from "../src/widgets/contracts";
import { Frame, StatusView } from "./shared/ui";
import { count, money, parseResult, useToolResult } from "./shared/use-tool-result";

// The OrdersTable widget, shown with list_orders results. It renders the
// page the model asked for, and pages further by calling list_orders itself
// through the host (app.callServerTool), with the same filters. The server
// checks that call's token and company exactly as it checks the model's.

type Filters = { from?: string; to?: string; customer?: string; product?: string; limit?: number };
type SortKey = "order_date" | "customer" | "total";

function OrdersTable() {
  const { app, state, setState, input, connectionError } = useToolResult<OrderList, Filters>("OrdersTable", orderListSchema);
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "order_date", descending: true });

  const rows = useMemo(() => {
    if (state.status !== "ready") return [];
    const sorted = [...state.data.orders];
    const { key, descending } = sort;
    sorted.sort((a, b) => {
      const order = key === "total" ? a.total - b.total : String(a[key]).localeCompare(String(b[key]));
      return descending ? -order : order;
    });
    return sorted;
  }, [state, sort]);

  if (state.status !== "ready") return <Frame title="Orders"><StatusView state={state} connectionError={connectionError} waiting="Loading orders…" /></Frame>;
  const { nextCursor } = state.data;

  async function loadMore() {
    if (!app || !nextCursor || state.status !== "ready") return;
    setLoading(true);
    setPageError(null);
    try {
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...(input ?? {}), cursor: nextCursor } });
      const next = parseResult(orderListSchema, result);
      if (next.status === "ready") {
        setState({ status: "ready", data: { orders: [...state.data.orders, ...next.data.orders], nextCursor: next.data.nextCursor } });
      } else if (next.status === "error") {
        setPageError(next.message);
      }
    } catch {
      setPageError("The next page couldn't be loaded. Try again, or ask the assistant for it.");
    } finally {
      setLoading(false);
    }
  }

  function askAbout(order: OrderSummary) {
    // Puts a message in the chat as if the user typed it: the model then
    // calls get_order. The widget never fetches the order itself.
    void app?.sendMessage({ role: "user", content: [{ type: "text", text: `Show me order ${order.order_no} in detail.` }] }).catch(() => {});
  }

  const header = (key: SortKey, label: string, numeric = false) => {
    const active = sort.key === key;
    return (
      <th className={numeric ? "num" : undefined} aria-sort={active ? (sort.descending ? "descending" : "ascending") : "none"}>
        <button className="sort" onClick={() => setSort({ key, descending: active ? !sort.descending : key !== "customer" })}>
          {label}
          {active ? (sort.descending ? " ↓" : " ↑") : ""}
        </button>
      </th>
    );
  };

  const filters = [
    input?.customer && `customer “${input.customer}”`,
    input?.product && `product “${input.product}”`,
    input?.from && `from ${input.from}`,
    input?.to && `to ${input.to}`,
  ].filter(Boolean);
  const total = rows.reduce((sum, o) => sum + o.total, 0);

  return (
    <Frame title="Orders" subtitle={filters.length > 0 ? `Filtered by ${filters.join(", ")}` : "All orders, newest first"}>
      {rows.length === 0 ? (
        <p className="notice">No orders match these filters.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Orders</caption>
            <thead>
              <tr>
                <th>Order</th>
                {header("order_date", "Date")}
                {header("customer", "Customer")}
                <th>City</th>
                <th className="num">Lines</th>
                <th className="num">Units</th>
                {header("total", "Total", true)}
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.order_no}>
                  <td>
                    <button className="link" onClick={() => askAbout(o)} title="Ask the assistant for this order's lines">
                      {o.order_no}
                    </button>
                  </td>
                  <td>{o.order_date}</td>
                  <td>{o.customer}</td>
                  <td>{o.city}</td>
                  <td className="num">{count(o.lines)}</td>
                  <td className="num">{count(o.units)}</td>
                  <td className="num">{money(o.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row footer">
        <span className="muted">
          {count(rows.length)} order(s) shown, total {money(total)}
        </span>
        {nextCursor ? (
          <button onClick={loadMore} disabled={loading || !app}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : rows.length > 0 ? (
          <span className="muted">That's all of them.</span>
        ) : null}
      </div>
      {pageError ? <p className="notice error" role="alert">{pageError}</p> : null}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
