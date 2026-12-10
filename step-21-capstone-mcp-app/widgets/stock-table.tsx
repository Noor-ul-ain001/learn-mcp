import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { stockListSchema, type StockList, type StockRow } from "../src/widgets/contracts";
import { DataTable, Gauge, StockPill, type Column } from "./lib";
import { Frame, StatusView } from "./shared/ui";
import { count, money, parseResult, useToolResult } from "./shared/use-tool-result";

// The stock table, shown with list_products results. The user can switch
// between all, low and out-of-stock products (the widget asks list_products
// again through the host, under the same token and company), page through
// them ten at a time, and ask for a reorder in the chat. It never writes.

const PAGE = 10;
type Filter = "all" | "low" | "out";

function StockTable() {
  const { app, state, input, connectionError } = useToolResult<StockList, { status?: Filter; search?: string; supplier?: string }>("Stock table", stockListSchema);
  const [data, setData] = useState<StockList | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.status === "ready") {
      setData(state.data);
      setPage(0);
    }
  }, [state]);
  useEffect(() => {
    if (input?.status) setFilter(input.status);
  }, [input]);

  if (!data) return <Frame eyebrow="Stock" title="Stock levels"><StatusView state={state} connectionError={connectionError} waiting="Reading stock levels…" /></Frame>;

  async function load(next: Filter, cursor?: string) {
    if (!app) return;
    setBusy(true);
    setError(null);
    try {
      const args: Record<string, unknown> = { status: next, limit: 50, ...(input?.search ? { search: input.search } : {}), ...(input?.supplier ? { supplier: input.supplier } : {}) };
      if (cursor) args.cursor = cursor;
      const result = parseResult(stockListSchema, await app.callServerTool({ name: "list_products", arguments: args }));
      if (result.status === "ready") {
        setData((old) => (cursor && old ? { ...result.data, products: [...old.products, ...result.data.products] } : result.data));
        if (!cursor) setPage(0);
        setFilter(next);
      } else if (result.status === "error") setError(result.message);
    } catch {
      setError("Couldn't load the products. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const pages = Math.max(1, Math.ceil(data.products.length / PAGE));
  const rows = data.products.slice(page * PAGE, page * PAGE + PAGE);
  const columns: Array<Column<StockRow>> = [
    { header: "Product", cell: (r) => <>{r.name}<small>{r.sku}</small></>, className: "name-cell" },
    { header: "On hand", cell: (r) => <>{count(r.on_hand)} <span className="muted">{r.unit}</span><Gauge row={r} /></> },
    { header: "Reorder at", cell: (r) => count(r.reorder_point), numeric: true },
    { header: "On order", cell: (r) => (r.on_order ? count(r.on_order) : "–"), numeric: true },
    { header: "Status", cell: (r) => <StockPill status={r.status} /> },
    { header: "Unit cost", cell: (r) => money(r.unit_cost), numeric: true },
    { header: "Supplier", cell: (r) => r.supplier ?? "–" },
  ];

  return (
    <Frame
      eyebrow="Stock"
      title="Stock levels"
      subtitle={`${data.low_stock_count} product(s) at or below their reorder point · costs in ${data.currency}`}
      aside={
        <div className="tabs" role="group" aria-label="Show">
          {(["all", "low", "out"] as const).map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} disabled={busy} onClick={() => void load(f)}>
              {f === "all" ? "All" : f === "low" ? "Low" : "Out"}
            </button>
          ))}
        </div>
      }
    >
      {error ? <p className="notice error" role="alert">{error}</p> : null}
      {rows.length === 0 ? (
        <p className="notice success">{filter === "all" ? "No products match." : "Nothing here: every product is above its reorder point."}</p>
      ) : (
        <DataTable rows={rows} rowKey={(r) => r.sku} columns={columns} />
      )}
      <div className="row footer">
        <div className="row">
          <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <span className="muted" aria-live="polite">Page {page + 1} of {pages}{data.nextCursor ? "+" : ""}</span>
          <button
            type="button"
            disabled={busy || (page + 1 >= pages && !data.nextCursor)}
            onClick={() => (page + 1 < pages ? setPage(page + 1) : void load(filter, data.nextCursor ?? undefined).then(() => setPage(page + 1)))}
          >
            Next
          </button>
        </div>
        {data.low_stock_count > 0 && app ? (
          <button
            type="button"
            className="primary"
            onClick={() => void app.sendMessage({ role: "user", content: [{ type: "text", text: "Open the reorder form for the products that are low or out of stock." }] }).catch(() => {})}
          >
            Reorder low stock
          </button>
        ) : null}
      </div>
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
