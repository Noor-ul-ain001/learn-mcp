import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { createdOrderSchema, MAX_ORDER_LINES, orderFormSchema, type CreatedOrder, type OrderForm } from "../src/widgets/contracts";
import { Frame, StatusView } from "./shared/ui";
import { money, parseResult, useToolResult } from "./shared/use-tool-result";

// The OrderForm widget, shown with open_order_form results. The model only
// opens and pre-fills it; the USER checks it and presses Create order, and
// only then does the widget call create_order through the host. create_order
// re-checks the token and company, takes the price from the database (never
// from this form) and saves the order and its lines in one transaction.

type Line = { product: string; quantity: number };

function OrderFormWidget() {
  const { app, state, connectionError } = useToolResult<OrderForm>("OrderForm", orderFormSchema);
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  // Take the model's pre-filled draft once, when the result arrives.
  const form = state.status === "ready" ? state.data : null;
  useEffect(() => {
    if (!form) return;
    setCustomer(form.draft.customer ?? "");
    setLines(form.draft.items.length > 0 ? form.draft.items.map((i) => ({ ...i })) : [{ product: "", quantity: 1 }]);
  }, [form]);

  const prices = useMemo(() => new Map(form?.products.map((p) => [p.name, p.list_price]) ?? []), [form]);

  if (!form) return <Frame title="New order"><StatusView state={state} connectionError={connectionError} waiting="Opening the order form…" /></Frame>;

  if (created) {
    return (
      <Frame title={`Order ${created.order_no} created`} subtitle={`${created.customer} (${created.city}) · ${created.order_date}`}>
        <p className="notice success" role="status">Saved. Total {money(created.total, form.currency)}.</p>
        <ul>
          {created.lines.map((l) => (
            <li key={l.line_no}>{l.quantity} × {l.product} at {money(l.unit_price)} = {money(l.line_total)}</li>
          ))}
        </ul>
      </Frame>
    );
  }

  const chosen = lines.filter((l) => l.product !== "");
  const duplicate = chosen.find((l, i) => chosen.findIndex((m) => m.product === l.product) !== i);
  const badQuantity = chosen.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 10_000);
  const estimate = chosen.reduce((sum, l) => sum + (prices.get(l.product) ?? 0) * l.quantity, 0);
  const problem = !customer
    ? "Choose a customer."
    : chosen.length === 0
      ? "Add at least one product."
      : duplicate
        ? `${duplicate.product} is listed twice: put the quantities on one line.`
        : badQuantity
          ? "Quantities must be whole numbers from 1 to 10,000."
          : null;

  const setLine = (index: number, change: Partial<Line>) => setLines(lines.map((l, i) => (i === index ? { ...l, ...change } : l)));

  async function submit() {
    if (!app || problem) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await app.callServerTool({ name: "create_order", arguments: { customer, items: chosen } });
      const saved = parseResult(createdOrderSchema, result);
      if (saved.status === "ready") {
        setCreated(saved.data);
        // Tell the conversation, so the model knows the order exists and
        // doesn't create it a second time.
        void app
          .sendMessage({ role: "user", content: [{ type: "text", text: `I created order ${saved.data.order_no} for ${saved.data.customer} in the order form (total ${money(saved.data.total, form?.currency)}).` }] })
          .catch(() => {});
      } else if (saved.status === "error") {
        setSaveError(saved.message);
      }
    } catch {
      setSaveError("The order couldn't be sent. Nothing was saved. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Frame title="New order" subtitle={`Prices are today's list prices in ${form.currency}; the server sets them when the order is saved.`}>
      {form.unmatched.length > 0 ? (
        <p className="notice">Not found in your company, so not filled in: {form.unmatched.join(", ")}.</p>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="row">
          <label htmlFor="customer">Customer</label>
          <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} required>
            <option value="">Choose a customer…</option>
            {form.customers.map((c) => (
              <option key={c.name} value={c.name}>{c.name} ({c.city})</option>
            ))}
          </select>
        </p>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Product</th><th className="num">Quantity</th><th className="num">Price</th><th className="num">Line total</th><th><span className="sr-only">Remove</span></th></tr></thead>
            <tbody>
              {lines.map((line, index) => (
                <tr key={index}>
                  <td>
                    <select aria-label={`Product, line ${index + 1}`} value={line.product} onChange={(e) => setLine(index, { product: e.target.value })}>
                      <option value="">Choose a product…</option>
                      {form.products.map((p) => (
                        <option key={p.name} value={p.name}>{p.name}{p.sku ? ` · ${p.sku}` : ""}</option>
                      ))}
                    </select>
                  </td>
                  <td className="num">
                    <input aria-label={`Quantity, line ${index + 1}`} type="number" min={1} max={10000} step={1} style={{ width: 90 }} value={line.quantity} onChange={(e) => setLine(index, { quantity: Number(e.target.value) })} />
                  </td>
                  <td className="num">{line.product ? money(prices.get(line.product) ?? 0) : "–"}</td>
                  <td className="num">{line.product ? money((prices.get(line.product) ?? 0) * line.quantity) : "–"}</td>
                  <td>
                    <button type="button" className="link" disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, i) => i !== index))}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="row footer">
          <button type="button" disabled={lines.length >= MAX_ORDER_LINES} onClick={() => setLines([...lines, { product: "", quantity: 1 }])}>Add a line</button>
          <span className="muted">Estimated total {money(estimate, form.currency)}</span>
        </div>
        <div className="row footer">
          <span className="muted" aria-live="polite">{problem ?? "Check the order, then create it."}</span>
          <button type="submit" className="primary" disabled={!app || saving || problem !== null}>{saving ? "Creating…" : "Create order"}</button>
        </div>
      </form>
      {saveError ? <p className="notice error" role="alert">{saveError}</p> : null}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<OrderFormWidget />);
