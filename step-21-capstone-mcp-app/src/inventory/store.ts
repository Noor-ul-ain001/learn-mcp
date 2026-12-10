import { ToolInputError, toNumber, type TenantQuery } from "../db";
import type { TenantContext } from "../tenant";
import { MAX_PO_LINES, type Dashboard, type PoCard, type PoStatus, type StockRow } from "../widgets/contracts";

// Every query the inventory tools run, in one place. Each function takes the
// query function of a forTenant() transaction (src/db.ts): the company is
// already set for row-level security, and every query ALSO filters by
// org_id = the caller's company itself, so the policy is the safety net and
// not the only filter (book lesson 19.5).
//
// Stock on hand is never stored: it is the sum of a product's movements
// (db/migrations/0002), computed here in one place (LEVELS).

/**
 * Each product with its stock on hand and the units already on order
 * (purchase orders waiting for approval or sent). $1 is the company.
 */
const LEVELS = `
  select p.product_id, p.sku, p.name, p.unit, p.unit_cost::float8 as unit_cost, p.reorder_point, p.reorder_qty,
         s.name as supplier, coalesce(m.on_hand, 0)::int as on_hand, coalesce(o.on_order, 0)::int as on_order
  from products p
  left join suppliers s on s.org_id = p.org_id and s.supplier_id = p.supplier_id
  left join (select product_id, sum(quantity) as on_hand from stock_movements where org_id = $1 group by product_id) m
         on m.product_id = p.product_id
  left join (select l.product_id, sum(l.quantity) as on_order
               from purchase_order_lines l
               join purchase_orders po on po.org_id = l.org_id and po.po_id = l.po_id
              where l.org_id = $1 and po.status in ('pending_approval', 'sent')
              group by l.product_id) o
         on o.product_id = p.product_id
  where p.org_id = $1`;

const STATUS = `case when on_hand <= 0 then 'out' when on_hand <= reorder_point then 'low' else 'ok' end`;
/** Most urgent first: the least stock relative to the reorder point. */
const URGENCY = `(on_hand::float8 / greatest(reorder_point, 1)), name`;

type LevelRow = StockRow & { product_id: number } & Record<string, unknown>;

const toStockRow = ({ product_id: _internal, ...row }: LevelRow): StockRow => row;

export interface StockFilter {
  search: string | null;
  supplier: string | null;
  status: "all" | "low" | "out";
  limit: number;
  offset: number;
}

/** One page of products with their stock, most urgent first. Asks for one extra row to know whether there is a next page. */
export async function stockPage(query: TenantQuery, orgId: string, filter: StockFilter): Promise<{ rows: StockRow[]; more: boolean }> {
  const rows = await query<LevelRow>(
    `select *, ${STATUS} as status from (${LEVELS}) levels
      where ($2::text is null or name ilike $2 or sku ilike $2)
        and ($3::text is null or supplier ilike $3)
        and ($4 = 'all' or ($4 = 'low' and on_hand <= reorder_point) or ($4 = 'out' and on_hand <= 0))
      order by ${URGENCY}
      limit $5 offset $6`,
    [orgId, filter.search, filter.supplier, filter.status, filter.limit + 1, filter.offset],
  );
  return { rows: rows.slice(0, filter.limit).map(toStockRow), more: rows.length > filter.limit };
}

/** How many products are at or below their reorder point. */
export async function lowStockCount(query: TenantQuery, orgId: string): Promise<number> {
  const [row] = await query<{ n: number }>(`select count(*)::int as n from (${LEVELS}) levels where on_hand <= reorder_point`, [orgId]);
  return row?.n ?? 0;
}

export interface ProductRef {
  product_id: number;
  sku: string;
  name: string;
  unit: string;
  unit_cost: number;
}

/**
 * A product of the caller's company, or null. Tried in order:
 *   1. its SKU or exact name (case doesn't matter);
 *   2. a loose name ("basmati rice"): every word must appear in the product's
 *      name, and exactly ONE product may match. Two or more matches return
 *      null, so a vague name can never write to the wrong product.
 * The evals showed models looking a product up first whenever the user's
 * words weren't its exact name; step 2 saves that extra call.
 */
export async function findProduct(query: TenantQuery, orgId: string, skuOrName: string): Promise<ProductRef | null> {
  const select = "select product_id, sku, name, unit, unit_cost::float8 as unit_cost from products";
  const [exact] = await query<ProductRef & Record<string, unknown>>(
    `${select} where org_id = $1 and (sku = upper($2) or lower(name) = lower($2))
      order by (sku = upper($2)) desc limit 1`,
    [orgId, skuOrName],
  );
  if (exact) return exact;
  const words = skuOrName.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  if (words.length === 0) return null;
  // position() rather than LIKE, so % and _ in the input are plain text.
  const loose = await query<ProductRef & Record<string, unknown>>(
    `${select} where org_id = $1
      and not exists (select 1 from unnest($2::text[]) w where position(w in lower(name)) = 0)
      limit 2`,
    [orgId, words],
  );
  return loose.length === 1 ? loose[0]! : null;
}

/** One product's stock line. */
export async function stockOf(query: TenantQuery, orgId: string, productId: number): Promise<StockRow | null> {
  const [row] = await query<LevelRow>(`select *, ${STATUS} as status from (${LEVELS}) levels where product_id = $2`, [orgId, productId]);
  return row ? toStockRow(row) : null;
}

export async function recentMovements(query: TenantQuery, orgId: string, productId: number, limit = 10) {
  return query<{ at: string; quantity: number; kind: string; note: string | null; po_number: string | null }>(
    `select to_char(m.recorded_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as at, m.quantity, m.kind, m.note, po.po_number
       from stock_movements m
       left join purchase_orders po on po.org_id = m.org_id and po.po_id = m.po_id
      where m.org_id = $1 and m.product_id = $2
      order by m.recorded_at desc, m.movement_id desc
      limit $3`,
    [orgId, productId, limit],
  );
}

export type MovementKind = "sale" | "adjustment" | "count";

export interface MovementResult {
  sku: string;
  name: string;
  kind: MovementKind;
  change: number;
  on_hand_before: number;
  on_hand_after: number;
}

/**
 * Records one stock movement. A sale takes `quantity` out; an adjustment adds
 * or removes a signed amount; a count sets the level to `quantity` (the
 * movement is the difference, and nothing is recorded if it is 0). Stock can
 * never go below zero. The product row is locked first, so two movements of
 * the same product at the same moment are applied one after the other.
 */
export async function recordMovement(
  query: TenantQuery,
  caller: TenantContext,
  input: { product: string; kind: MovementKind; quantity: number; note: string | null },
): Promise<MovementResult> {
  const product = await findProduct(query, caller.orgId, input.product);
  if (!product) throw new ToolInputError(`No product "${input.product}" in your company. Use list_products to find its SKU.`);
  await query("select product_id from products where org_id = $1 and product_id = $2 for update", [caller.orgId, product.product_id]);
  const [level] = await query<{ on_hand: number }>(
    "select coalesce(sum(quantity), 0)::int as on_hand from stock_movements where org_id = $1 and product_id = $2",
    [caller.orgId, product.product_id],
  );
  const before = level?.on_hand ?? 0;
  const change = input.kind === "sale" ? -input.quantity : input.kind === "count" ? input.quantity - before : input.quantity;
  if (input.kind === "sale" && input.quantity <= 0) throw new ToolInputError("A sale's quantity must be at least 1.");
  if (input.kind === "adjustment" && input.quantity === 0) throw new ToolInputError("An adjustment can't be 0: use a positive number to add stock or a negative one to remove it.");
  if (before + change < 0) {
    throw new ToolInputError(`Only ${before} ${product.unit} of ${product.name} are in stock, so ${Math.abs(change)} can't be taken out. Nothing was recorded. If the shelf count is different, record a count instead.`);
  }
  if (change !== 0) {
    await query("insert into stock_movements (org_id, product_id, quantity, kind, note, recorded_by) values ($1, $2, $3, $4, $5, $6)", [
      caller.orgId,
      product.product_id,
      change,
      input.kind,
      input.note,
      caller.userId,
    ]);
  }
  return { sku: product.sku, name: product.name, kind: input.kind, change, on_hand_before: before, on_hand_after: before + change };
}

// ---------------------------------------------------------------------------
// Reordering

/** Enough to get back above the reorder point, and at least the usual order; 0 if stock plus what is on order is enough. */
export function suggestedQty(row: Pick<StockRow, "on_hand" | "on_order" | "reorder_point" | "reorder_qty">): number {
  const available = row.on_hand + row.on_order;
  if (available > row.reorder_point) return 0;
  return Math.max(row.reorder_qty, row.reorder_point - available + 1);
}

/** Products that need reordering, grouped by supplier, the most urgent supplier first. */
export async function reorderNeeds(query: TenantQuery, orgId: string) {
  const rows = await query<LevelRow & { lead_time_days: number | null }>(
    `select levels.*, ${STATUS} as status, s.lead_time_days
       from (${LEVELS}) levels
       left join suppliers s on s.org_id = $1 and s.name = levels.supplier
      where on_hand + on_order <= reorder_point
      order by ${URGENCY}`,
    [orgId],
  );
  const bySupplier = new Map<string, { name: string; lead_time_days: number; lines: Array<ReturnType<typeof reorderLine>> }>();
  for (const row of rows) {
    const name = row.supplier ?? "No supplier set";
    const group = bySupplier.get(name) ?? { name, lead_time_days: row.lead_time_days ?? 0, lines: [] };
    group.lines.push(reorderLine(row));
    bySupplier.set(name, group);
  }
  return [...bySupplier.values()];
}

function reorderLine(row: LevelRow) {
  return {
    sku: row.sku,
    name: row.name,
    unit: row.unit,
    on_hand: row.on_hand,
    reorder_point: row.reorder_point,
    on_order: row.on_order,
    suggested_qty: suggestedQty(row),
    unit_cost: row.unit_cost,
  };
}

// ---------------------------------------------------------------------------
// Purchase orders

export interface NewPurchaseOrder {
  supplier: string;
  lines: Array<{ product: string; quantity: number }>;
  note: string | null;
  /** The idempotency key: a draft's id, or a fresh one per form submit. */
  requestKey: string;
}

/**
 * Creates a purchase order waiting for approval, priced at today's unit costs
 * from the database (never from the caller). The same request key twice gives
 * back the first order instead of a second one. Returns its id and number.
 */
export async function createPurchaseOrder(query: TenantQuery, caller: TenantContext, input: NewPurchaseOrder): Promise<{ poId: number; poNumber: string; created: boolean }> {
  const existing = await query<{ po_id: number; po_number: string }>("select po_id, po_number from purchase_orders where org_id = $1 and request_key = $2", [caller.orgId, input.requestKey]);
  if (existing[0]) return { poId: existing[0].po_id, poNumber: existing[0].po_number, created: false };

  if (input.lines.length === 0) throw new ToolInputError("A purchase order needs at least one line.");
  if (input.lines.length > MAX_PO_LINES) throw new ToolInputError(`A purchase order can have at most ${MAX_PO_LINES} lines.`);
  const [supplier] = await query<{ supplier_id: number; name: string }>("select supplier_id, name from suppliers where org_id = $1 and lower(name) = lower($2)", [caller.orgId, input.supplier]);
  if (!supplier) throw new ToolInputError(`No supplier "${input.supplier}" in your company. Use list_suppliers to see their exact names.`);

  const products: ProductRef[] = [];
  const missing: string[] = [];
  for (const line of input.lines) {
    const product = await findProduct(query, caller.orgId, line.product);
    if (product) products.push(product);
    else missing.push(line.product);
  }
  if (missing.length > 0) throw new ToolInputError(`Not found in your company: ${missing.join(", ")}. Use list_products to find the right SKUs. Nothing was created.`);
  const twice = products.find((p, i) => products.findIndex((q) => q.product_id === p.product_id) !== i);
  if (twice) throw new ToolInputError(`${twice.name} is listed twice: put its quantities on one line.`);

  // One purchase-order number at a time per company, so two orders created
  // at once can't take the same number.
  await query("select pg_advisory_xact_lock(hashtextextended($1, 21))", [caller.orgId]);
  const [next] = await query<{ n: number }>("select coalesce(max(substring(po_number from 4)::int), 0)::int + 1 as n from purchase_orders where org_id = $1", [caller.orgId]);
  const poNumber = `PO-${String(next?.n ?? 1).padStart(4, "0")}`;
  const [po] = await query<{ po_id: number }>(
    `insert into purchase_orders (org_id, po_number, supplier_id, request_key, note, created_by) values ($1, $2, $3, $4, $5, $6) returning po_id`,
    [caller.orgId, poNumber, supplier.supplier_id, input.requestKey, input.note, caller.userId],
  );
  for (const [i, product] of products.entries()) {
    await query("insert into purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) values ($1, $2, $3, $4, $5, $6)", [
      caller.orgId,
      po!.po_id,
      i + 1,
      product.product_id,
      input.lines[i]!.quantity,
      product.unit_cost,
    ]);
  }
  return { poId: po!.po_id, poNumber, created: true };
}

export async function setWorkflowId(query: TenantQuery, orgId: string, poId: number, workflowId: string): Promise<void> {
  await query("update purchase_orders set workflow_id = $3, updated_at = now() where org_id = $1 and po_id = $2", [orgId, poId, workflowId]);
}

interface PoRow extends Record<string, unknown> {
  po_id: number;
  po_number: string;
  status: PoStatus;
  supplier: string;
  supplier_email: string | null;
  lead_time_days: number;
  note: string | null;
  created_by: string;
  created_at: string;
  decided_at: string | null;
  sent_at: string | null;
  expected_on: string | null;
  received_at: string | null;
  reminders: number;
  overdue: boolean;
  reason: string | null;
  workflow_id: string | null;
}

const PO_SELECT = `
  select po.po_id, po.po_number, po.status, s.name as supplier, s.email as supplier_email, s.lead_time_days, po.note, po.created_by,
         to_char(po.created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as created_at,
         to_char(po.decided_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as decided_at,
         to_char(po.sent_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as sent_at,
         to_char(po.expected_on, 'YYYY-MM-DD') as expected_on,
         to_char(po.received_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as received_at,
         po.reminders, (po.status = 'sent' and po.expected_on < current_date) as overdue, po.reason, po.workflow_id
    from purchase_orders po
    join suppliers s on s.org_id = po.org_id and s.supplier_id = po.supplier_id
   where po.org_id = $1`;

/** A purchase order's row (with its workflow id), by number. */
export async function findPo(query: TenantQuery, orgId: string, poNumber: string): Promise<PoRow | null> {
  const [row] = await query<PoRow>(`${PO_SELECT} and po.po_number = upper($2)`, [orgId, poNumber]);
  return row ?? null;
}

function nextStep(row: PoRow): string {
  switch (row.status) {
    case "pending_approval":
      return "Waiting for a manager to approve or reject it (decide_purchase_order).";
    case "sent":
      return row.overdue
        ? `Overdue: expected on ${row.expected_on}. Chase ${row.supplier}, then record the delivery with receive_delivery when it arrives.`
        : `Sent to ${row.supplier}; expected on ${row.expected_on}. Record the delivery with receive_delivery when it arrives.`;
    case "received":
      return "Received and added to stock. Nothing more to do.";
    default:
      return "Closed. Create a new purchase order if the goods are still needed.";
  }
}

/** The purchase-order card: the order, its lines, what was received, and what happens next. */
export async function poCard(query: TenantQuery, caller: TenantContext, poNumber: string, currency: string): Promise<PoCard | null> {
  const row = await findPo(query, caller.orgId, poNumber);
  if (!row) return null;
  const lines = await query<{ line_no: number; sku: string; name: string; quantity: number; unit_cost: number; received: number | null }>(
    `select l.line_no, p.sku, p.name, l.quantity, l.unit_cost::float8 as unit_cost,
            (select sum(m.quantity)::int from stock_movements m
              where m.org_id = l.org_id and m.po_id = l.po_id and m.product_id = l.product_id) as received
       from purchase_order_lines l
       join products p on p.org_id = l.org_id and p.product_id = l.product_id
      where l.org_id = $1 and l.po_id = $2
      order by l.line_no`,
    [caller.orgId, row.po_id],
  );
  const priced = lines.map((l) => ({ ...l, received: row.status === "received" ? (l.received ?? 0) : l.received, line_total: Math.round(l.quantity * l.unit_cost * 100) / 100 }));
  return {
    po_number: row.po_number,
    status: row.status,
    supplier: { name: row.supplier, email: row.supplier_email, lead_time_days: row.lead_time_days },
    lines: priced,
    total: Math.round(priced.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100,
    currency,
    note: row.note,
    created_at: row.created_at,
    decided_at: row.decided_at,
    sent_at: row.sent_at,
    expected_on: row.expected_on,
    received_at: row.received_at,
    reminders: row.reminders,
    overdue: row.overdue,
    reason: row.reason,
    next_step: nextStep(row),
    can_decide: row.status === "pending_approval" && caller.role === "admin",
    can_receive: row.status === "sent",
  };
}

export async function listPurchaseOrders(query: TenantQuery, orgId: string, status: PoStatus | "open" | "all", limit: number) {
  return query<{ po_number: string; supplier: string; status: PoStatus; created_at: string; expected_on: string | null; total: number; overdue: boolean }>(
    `select po.po_number, s.name as supplier, po.status, to_char(po.created_at at time zone 'UTC', 'YYYY-MM-DD') as created_at,
            to_char(po.expected_on, 'YYYY-MM-DD') as expected_on,
            coalesce((select sum(l.quantity * l.unit_cost) from purchase_order_lines l where l.org_id = po.org_id and l.po_id = po.po_id), 0)::float8 as total,
            (po.status = 'sent' and po.expected_on < current_date) as overdue
       from purchase_orders po
       join suppliers s on s.org_id = po.org_id and s.supplier_id = po.supplier_id
      where po.org_id = $1
        and ($2 = 'all' or ($2 = 'open' and po.status in ('pending_approval', 'sent')) or po.status = $2)
      order by po.created_at desc, po.po_id desc
      limit $3`,
    [orgId, status, limit],
  );
}

/**
 * Records a delivery: one receipt movement per line (the ordered quantity
 * unless the caller gives what actually arrived), then marks the order
 * received. Receiving twice adds nothing: the order must still be sent, and
 * there is one receipt per line (a unique key).
 */
export async function receiveDelivery(
  query: TenantQuery,
  caller: TenantContext,
  poNumber: string,
  received: Array<{ product: string; quantity: number }>,
  note: string | null,
): Promise<{ po: PoRow; lines: Array<{ sku: string; name: string; ordered: number; received: number }> }> {
  const po = await findPo(query, caller.orgId, poNumber);
  if (!po) throw new ToolInputError(`No purchase order ${poNumber} in your company. Use list_purchase_orders to find it.`);
  // Lock the order, so two people receiving it at once can't both add stock.
  await query("select po_id from purchase_orders where org_id = $1 and po_id = $2 for update", [caller.orgId, po.po_id]);
  const [now] = await query<{ status: PoStatus }>("select status from purchase_orders where org_id = $1 and po_id = $2", [caller.orgId, po.po_id]);
  if (now?.status !== "sent") {
    throw new ToolInputError(`${po.po_number} is ${now?.status.replace("_", " ")}, so there is no delivery to record. Only a sent purchase order can be received.`);
  }
  const lines = await query<{ product_id: number; sku: string; name: string; quantity: number }>(
    `select l.product_id, p.sku, p.name, l.quantity from purchase_order_lines l join products p on p.org_id = l.org_id and p.product_id = l.product_id
      where l.org_id = $1 and l.po_id = $2 order by l.line_no`,
    [caller.orgId, po.po_id],
  );
  const given = new Map<number, number>();
  for (const r of received) {
    const product = await findProduct(query, caller.orgId, r.product);
    const line = product ? lines.find((l) => l.product_id === product.product_id) : undefined;
    if (!line) throw new ToolInputError(`"${r.product}" is not on ${po.po_number}. Nothing was recorded.`);
    if (r.quantity > line.quantity * 2) throw new ToolInputError(`${r.quantity} of ${line.name} is more than twice what was ordered (${line.quantity}). Check the delivery note. Nothing was recorded.`);
    given.set(line.product_id, r.quantity);
  }
  const done: Array<{ sku: string; name: string; ordered: number; received: number }> = [];
  for (const line of lines) {
    const qty = given.get(line.product_id) ?? line.quantity;
    if (qty > 0) {
      await query(
        `insert into stock_movements (org_id, product_id, quantity, kind, note, po_id, recorded_by) values ($1, $2, $3, 'receipt', $4, $5, $6)
         on conflict (org_id, po_id, product_id) do nothing`,
        [caller.orgId, line.product_id, qty, note ?? `Delivery for ${po.po_number}`, po.po_id, caller.userId],
      );
    }
    done.push({ sku: line.sku, name: line.name, ordered: line.quantity, received: qty });
  }
  await query("update purchase_orders set status = 'received', received_by = $3, received_at = now(), updated_at = now() where org_id = $1 and po_id = $2", [
    caller.orgId,
    po.po_id,
    caller.userId,
  ]);
  return { po, lines: done };
}

/** Cancels an order that is waiting for approval or sent. Returns its row as it was. */
export async function cancelPurchaseOrder(query: TenantQuery, caller: TenantContext, poNumber: string, reason: string): Promise<PoRow> {
  const po = await findPo(query, caller.orgId, poNumber);
  if (!po) throw new ToolInputError(`No purchase order ${poNumber} in your company. Use list_purchase_orders to find it.`);
  const rows = await query(
    `update purchase_orders set status = 'cancelled', reason = $3, decided_by = coalesce(decided_by, $4), updated_at = now()
      where org_id = $1 and po_id = $2 and status in ('pending_approval', 'sent') returning po_id`,
    [caller.orgId, po.po_id, reason.slice(0, 300), caller.userId],
  );
  if (rows.length === 0) throw new ToolInputError(`${po.po_number} is already ${po.status.replace("_", " ")}, so it can't be cancelled.`);
  return po;
}

// ---------------------------------------------------------------------------
// The dashboard

export async function dashboardData(query: TenantQuery, orgId: string): Promise<Omit<Dashboard, "currency">> {
  const [kpis] = await query<Record<string, unknown>>(
    `select coalesce(sum(greatest(on_hand, 0) * unit_cost), 0)::float8 as stock_value,
            count(*)::int as products,
            count(*) filter (where on_hand <= reorder_point and on_hand > 0)::int as low_stock,
            count(*) filter (where on_hand <= 0)::int as out_of_stock
       from (${LEVELS}) levels`,
    [orgId],
  );
  const [pos] = await query<{ open_pos: number; overdue_pos: number }>(
    `select count(*) filter (where status in ('pending_approval', 'sent'))::int as open_pos,
            count(*) filter (where status = 'sent' and expected_on < current_date)::int as overdue_pos
       from purchase_orders where org_id = $1`,
    [orgId],
  );
  const low = await stockPage(query, orgId, { search: null, supplier: null, status: "low", limit: 8, offset: 0 });
  const open = await listPurchaseOrders(query, orgId, "open", 8);
  const trend = await query<{ day: string; units_in: number; units_out: number }>(
    `select to_char(d, 'YYYY-MM-DD') as day,
            coalesce(sum(m.quantity) filter (where m.quantity > 0), 0)::int as units_in,
            coalesce(-sum(m.quantity) filter (where m.quantity < 0), 0)::int as units_out
       from generate_series(current_date - 13, current_date, interval '1 day') as d
       left join stock_movements m on m.org_id = $1 and m.recorded_at >= d and m.recorded_at < d + interval '1 day'
      group by d order by d`,
    [orgId],
  );
  return {
    kpis: {
      stock_value: Math.round(toNumber(kpis?.stock_value) * 100) / 100,
      products: toNumber(kpis?.products),
      low_stock: toNumber(kpis?.low_stock),
      out_of_stock: toNumber(kpis?.out_of_stock),
      open_pos: pos?.open_pos ?? 0,
      overdue_pos: pos?.overdue_pos ?? 0,
    },
    low_stock: low.rows,
    open_pos: open.map((p) => ({ po_number: p.po_number, supplier: p.supplier, status: p.status, expected_on: p.expected_on, total: p.total, overdue: p.overdue })),
    movement_trend: trend,
  };
}
