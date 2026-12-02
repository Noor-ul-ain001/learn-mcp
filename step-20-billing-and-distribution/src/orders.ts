// Orders ke tools ki SQL: list_orders (filters + cursor pagination) aur get_sales_summary.
// Har query mein company $1 hai (verified token se), aur revenue ka formula wahi jo
// answer_business_question use karta hai (REVENUE), taake dono tools hamesha ek jaise totals dein.
import type { Client } from "pg";
import { REVENUE, type Row } from "./sales";

// ───────────── list_orders ─────────────

export type OrderFilters = {
  from?: string; // YYYY-MM-DD, shamil
  to?: string; // YYYY-MM-DD, shamil
  customer?: string; // poora naam, case ki parwah nahi
  product?: string; // poora naam, case ki parwah nahi
};

export type OrderSummary = {
  orderNo: string;
  orderDate: string;
  customer: string;
  lines: number;
  units: number;
  total: number;
  /** Step 16: customer ka note. Untrusted data: kabhi hidayat ke taur par nahi parha jata. */
  note: string | null;
};

// Cursor: pichle page ki aakhri row ki (date, id). "Keyset" pagination: OFFSET ke bajaye
// "is row se purane" maangte hain, is liye page 50 bhi utna hi tez hai jitna page 1, aur
// beech mein naya order aa jaye to rows dobara ya chhooti nahi.
type Cursor = { d: string; id: number };

export function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Model ka diya cursor sirf shakal check ke baad. Ghalat ho to null (tool saaf error deta hai). */
export function decodeCursor(s: string): Cursor | null {
  try {
    const c = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<Cursor>;
    if (typeof c.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(c.d) && Number.isInteger(c.id) && (c.id as number) > 0) {
      return { d: c.d, id: c.id as number };
    }
  } catch {
    // neeche null
  }
  return null;
}

export async function listOrders(db: Client, orgId: string, f: OrderFilters, limit: number, after: Cursor | null) {
  const res = await db.query<OrderSummary & { orderId: number }>(
    `SELECT o.order_id AS "orderId", o.order_no AS "orderNo", to_char(o.order_date, 'YYYY-MM-DD') AS "orderDate",
            c.name AS customer, o.note AS note, count(*)::int AS lines, sum(i.quantity)::int AS units, ${REVENUE} AS total
       FROM orders o
       JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND ($3::date IS NULL OR o.order_date <= $3::date)
        AND ($4::text IS NULL OR lower(c.name) = lower($4::text))
        AND ($5::text IS NULL OR EXISTS (
              SELECT 1 FROM order_items i2
                JOIN products p ON p.org_id = i2.org_id AND p.product_id = i2.product_id
               WHERE i2.org_id = o.org_id AND i2.order_id = o.order_id AND lower(p.name) = lower($5::text)))
        AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
      GROUP BY o.order_id, o.order_no, o.order_date, c.name, o.note
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $8`,
    [orgId, f.from ?? null, f.to ?? null, f.customer ?? null, f.product ?? null, after?.d ?? null, after?.id ?? null, limit + 1],
  );
  // Ek row zyada maangi thi: woh mile to aur pages hain.
  const page = res.rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = res.rows.length > limit && last ? encodeCursor({ d: last.orderDate, id: last.orderId }) : undefined;
  const orders: OrderSummary[] = page.map(({ orderId: _id, ...o }) => o);
  return { orders, nextCursor };
}

// ───────────── get_sales_summary ─────────────

export const GROUPS = {
  month: { key: "to_char(o.order_date, 'YYYY-MM')", label: "month", order: "1" },
  product: { key: "p.name", label: "product", order: "revenue DESC" },
  customer: { key: "c.name", label: "customer", order: "revenue DESC" },
} as const;
export type GroupBy = keyof typeof GROUPS;

export async function salesSummary(db: Client, orgId: string, groupBy: GroupBy, f: Pick<OrderFilters, "from" | "to">, limit: number) {
  // key aur order hamari fixed list (GROUPS) se aate hain, model se nahi, is liye SQL mein likhna safe hai.
  const g = GROUPS[groupBy];
  const res = await db.query<Row>(
    `SELECT ${g.key} AS "${g.label}", ${REVENUE} AS revenue,
            count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units
       FROM orders o
       JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE o.org_id = $1
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND ($3::date IS NULL OR o.order_date <= $3::date)
      GROUP BY 1
      ORDER BY ${g.order}
      LIMIT $4`,
    [orgId, f.from ?? null, f.to ?? null, limit],
  );
  const totals = await db.query<{ revenue: number | null; orders: number }>(
    `SELECT ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND ($3::date IS NULL OR o.order_date <= $3::date)`,
    [orgId, f.from ?? null, f.to ?? null],
  );
  return { rows: res.rows, total: { revenue: totals.rows[0].revenue ?? 0, orders: totals.rows[0].orders } };
}

// ───────────── open_order_form (step 9) ─────────────

/** Order form ke dropdowns: company ke customers aur products (list price ke saath), naam ke hisaab se. */
export async function orderFormOptions(db: Client, orgId: string, max = 200) {
  const customers = await db.query<{ name: string }>(`SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2`, [orgId, max]);
  const products = await db.query<{ name: string; listPrice: string }>(
    `SELECT name, list_price AS "listPrice" FROM products WHERE org_id = $1 ORDER BY name LIMIT $2`,
    [orgId, max],
  );
  return {
    customers: customers.rows.map((c) => c.name),
    products: products.rows.map((p) => ({ name: p.name, listPrice: Number(p.listPrice) })),
  };
}

// ───────────── create_order ─────────────

export type NewOrder = { customer: string; orderDate: string; items: { product: string; quantity: number }[]; note?: string };

export type CreatedOrder = {
  orderNo: string;
  orderDate: string;
  customer: string;
  items: { lineNo: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
  note: string | null;
};

/** Validation ki ghalti jo model theek kar sake (ghalat naam waghera). Database ki ghalti nahi. */
export class OrderInputError extends Error {}

/**
 * Order aur us ki saari lines EK transaction mein (forTenant ka transaction): ya sab save hota hai, ya kuch bhi nahi.
 * Koi bhi error (OrderInputError bhi) forTenant tak jata hai, jo ROLLBACK karta hai.
 * Har line par product ki aaj ki list_price unit_price mein copy hoti hai (step 5 ka design):
 * kal catalog price badle to bhi yeh order apni price par rahega.
 */
export async function createOrder(db: Client, orgId: string, input: NewOrder): Promise<CreatedOrder> {
  const customer = await db.query<{ customer_id: number; name: string }>(
    `SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(name) = lower($2)`,
    [orgId, input.customer],
  );
  // "Nahi mila" hamesha ek jaisa: customer maujood hi nahi, ya kisi aur company ka hai, dono mein yahi jawab.
  if (customer.rows.length === 0) throw new OrderInputError(`No customer named "${input.customer}" in your company.`);

  const names = input.items.map((i) => i.product);
  const products = await db.query<{ product_id: number; name: string; list_price: string }>(
    `SELECT product_id, name, list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [orgId, names.map((n) => n.toLowerCase())],
  );
  const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
  const missing = names.filter((n) => !byName.has(n.toLowerCase()));
  if (missing.length) throw new OrderInputError(`No product named ${missing.map((m) => `"${m}"`).join(", ")} in your catalog.`);

  // Order number company ke andar agla "SO-n". Do log ek saath order banayein to dono ko ek hi number na mile:
  // advisory lock (sirf is company ke liye, transaction khatam hote hi khud khulta hai) unhein baari baari chalata hai.
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('orders:' || $1))`, [orgId]);
  const next = await db.query<{ n: number }>(
    `SELECT coalesce(max(substring(order_no FROM '^SO-([0-9]+)$')::int), 0) + 1 AS n FROM orders WHERE org_id = $1`,
    [orgId],
  );
  const orderNo = `SO-${String(next.rows[0].n).padStart(4, "0")}`;

  const order = await db.query<{ order_id: number }>(
    `INSERT INTO orders (org_id, order_no, customer_id, order_date, note) VALUES ($1, $2, $3, $4, $5) RETURNING order_id`,
    [orgId, orderNo, customer.rows[0].customer_id, input.orderDate, input.note || null],
  );
  const items = input.items.map((it, k) => {
    const p = byName.get(it.product.toLowerCase())!;
    const unitPrice = Number(p.list_price);
    return { lineNo: k + 1, productId: p.product_id, product: p.name, quantity: it.quantity, unitPrice, lineTotal: unitPrice * it.quantity };
  });
  // Saari lines ek INSERT mein. unit_price yahan hum list_price se copy karte hain (upar parhi thi, isi transaction mein).
  await db.query(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, $2, x.line_no, x.product_id, x.quantity, x.unit_price
       FROM unnest($3::int[], $4::int[], $5::int[], $6::numeric[]) AS x(line_no, product_id, quantity, unit_price)`,
    [orgId, order.rows[0].order_id, items.map((i) => i.lineNo), items.map((i) => i.productId), items.map((i) => i.quantity), items.map((i) => i.unitPrice)],
  );
  const total = Math.round(items.reduce((s, i) => s + i.lineTotal, 0) * 100) / 100;
  return {
    orderNo,
    orderDate: input.orderDate,
    customer: customer.rows[0].name,
    items: items.map(({ productId: _id, ...i }) => i),
    total,
    note: input.note || null,
  };
}

// ───────────── Draft order (step 11) ─────────────

/**
 * Draft mein daalne se pehle naam check: customer aur products is company mein hain? Asal (database wale)
 * naam lautata hai, taake draft mein hamesha sahi spelling ho. "Nahi mila" ka jawab create_order jaisa: kisi aur
 * company ka naam aur ghalat naam ek jaise.
 */
export async function canonicalNames(db: Client, orgId: string, customer: string | undefined, products: string[]) {
  let customerName: string | undefined;
  if (customer !== undefined) {
    const c = await db.query<{ name: string }>(`SELECT name FROM customers WHERE org_id = $1 AND lower(name) = lower($2)`, [orgId, customer]);
    if (c.rows.length === 0) throw new OrderInputError(`No customer named "${customer}" in your company.`);
    customerName = c.rows[0].name;
  }
  const byLower = new Map<string, string>();
  if (products.length) {
    const p = await db.query<{ name: string }>(`SELECT name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`, [
      orgId,
      products.map((n) => n.toLowerCase()),
    ]);
    for (const r of p.rows) byLower.set(r.name.toLowerCase(), r.name);
    const missing = products.filter((n) => !byLower.has(n.toLowerCase()));
    if (missing.length) throw new OrderInputError(`No product named ${missing.map((m) => `"${m}"`).join(", ")} in your catalog.`);
  }
  return { customer: customerName, product: (n: string) => byLower.get(n.toLowerCase())! };
}
