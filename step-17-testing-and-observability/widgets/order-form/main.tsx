// OrderForm: open_order_form company ke customers aur products deta hai; user form bharta hai, aur
// widget khud create_order chalata hai (callServerTool -> host -> hamara server). Server company aur role
// har call par token aur database se dobara leta hai, is liye widget kisi aur company mein order nahi bana sakta.
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { pkr, textOf, useToolData } from "../shared/useToolData";

type Product = { name: string; listPrice: number };
type Data = { customers: string[]; products: Product[]; today: string };
type Line = { product: string; quantity: number };
type Created = { orderNo: string; orderDate: string; customer: string; total: number; items: { product: string; quantity: number }[] };

function OrderForm() {
  const { app, data, error } = useToolData<Data>("OrderForm");
  const [customer, setCustomer] = useState("");
  const [date, setDate] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  const prices = useMemo(() => new Map((data?.products ?? []).map((p) => [p.name, p.listPrice])), [data]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the order form…</p>;

  const filled = lines.filter((l) => l.product);
  const total = filled.reduce((s, l) => s + (prices.get(l.product) ?? 0) * l.quantity, 0);
  const duplicate = new Set(filled.map((l) => l.product)).size !== filled.length;
  const canSubmit = !!customer && filled.length > 0 && !duplicate && filled.every((l) => l.quantity >= 1) && !saving;

  const setLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...patch } : l)));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!app || !canSubmit) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: { customer, ...(date && { order_date: date }), items: filled },
      });
      // Server ka error (ghalat naam, future date...) saaf text mein aata hai: wahi dikhao.
      if (result.isError) throw new Error(textOf(result));
      const order = result.structuredContent as Created;
      setCreated(order);
      // Model ko chupke se batao (chat mein naya message nahi), taake agle sawal mein use pata ho.
      await app.updateModelContext({
        content: [{ type: "text", text: `The user created order ${order.orderNo} for ${order.customer} (${pkr(order.total)}) using the order form.` }],
      }).catch(() => {});
    } catch (err) {
      setSaveError(err instanceof Error && err.message ? err.message : "The order could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  if (created) {
    return (
      <main>
        <h1 className="success">✓ Order {created.orderNo} created</h1>
        <p className="sub">
          {created.customer} · {created.orderDate} · {pkr(created.total)}
        </p>
        <ul>
          {created.items.map((i) => (
            <li key={i.product}>
              {i.quantity} × {i.product}
            </li>
          ))}
        </ul>
        <button
          onClick={() => {
            setCreated(null);
            setLines([{ product: "", quantity: 1 }]);
          }}
        >
          New order
        </button>
      </main>
    );
  }

  return (
    <form onSubmit={submit}>
      <h1>New order</h1>
      <p className="sub">Prices are today's list prices and are saved on the order.</p>
      <div className="row">
        <label>
          Customer{" "}
          <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
            <option value="">Choose…</option>
            {data.customers.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          Date <input type="date" value={date} max={data.today} placeholder={data.today} onChange={(e) => setDate(e.target.value)} />
        </label>
        <span className="muted" style={{ fontSize: 12 }}>
          (blank = today)
        </span>
      </div>
      <table className="mt">
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">Qty</th>
            <th scope="col" className="num">Line total</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td>
                <select aria-label={`Product, line ${i + 1}`} value={l.product} onChange={(e) => setLine(i, { product: e.target.value })}>
                  <option value="">Choose…</option>
                  {data.products.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name} ({pkr(p.listPrice)})
                    </option>
                  ))}
                </select>
              </td>
              <td className="num">
                <input
                  aria-label={`Quantity, line ${i + 1}`}
                  type="number"
                  min={1}
                  max={10000}
                  value={l.quantity}
                  style={{ width: 80 }}
                  onChange={(e) => setLine(i, { quantity: Math.max(1, Math.min(10000, Math.floor(Number(e.target.value) || 1))) })}
                />
              </td>
              <td className="num">{l.product ? pkr((prices.get(l.product) ?? 0) * l.quantity) : "—"}</td>
              <td>
                {lines.length > 1 && (
                  <button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => setLines(lines.filter((_, k) => k !== i))}>
                    ✕
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={2}>Total</td>
            <td className="num">{pkr(total)}</td>
            <td />
          </tr>
        </tfoot>
      </table>
      {duplicate && <p className="error">Each product can appear once. Add up the quantity instead.</p>}
      {saveError && <p className="error" role="alert">{saveError}</p>}
      <div className="row mt">
        <button type="button" disabled={lines.length >= 20} onClick={() => setLines([...lines, { product: "", quantity: 1 }])}>
          + Add line
        </button>
        <span className="spacer" />
        <button type="submit" className="primary" disabled={!canSubmit}>
          {saving ? "Saving…" : "Create order"}
        </button>
      </div>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
