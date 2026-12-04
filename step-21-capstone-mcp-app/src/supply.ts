// SupplyLoop ka business logic: Buy (requests, approvals, PO) → Ship (shipments) → Stock (movements) → Install (jobs).
// Har function sirf tenant context se company leta hai (kabhi tool input se nahi), har query forTenant ke andar (RLS)
// aur WHERE org_id = $1 ke saath (do diwarein). Errors model ke liye saaf aur recoverable: SupplyError.
import type { Client } from "pg";
import { forTenant, type Tenant } from "./db";
import type { TenantContext } from "./tenant";

export class SupplyError extends Error {}

type Ctx = Pick<TenantContext, "orgId" | "tier" | "databaseBinding">;
const money = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** Har company ke liye agla number (PR-0001, PO-0001, JOB-0001). Advisory lock: do ek saath banne wale ek number na lein. */
async function nextNo(db: Client, orgId: string, prefix: "PR" | "PO" | "JOB", table: string, column: string): Promise<string> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${orgId}:${prefix}`]);
  const r = await db.query<{ n: number }>(
    `SELECT coalesce(max(substring(${column} from '[0-9]+$')::int), 0) + 1 AS n FROM ${table} WHERE org_id = $1`,
    [orgId],
  );
  return `${prefix}-${String(r.rows[0].n).padStart(4, "0")}`;
}

async function idByName(db: Client, orgId: string, table: "departments" | "vendors" | "products" | "technicians", idCol: string, name: string): Promise<number> {
  const extra = table === "products" ? " OR lower(sku) = lower($2)" : "";
  const r = await db.query<{ id: number }>(`SELECT ${idCol} AS id FROM ${table} WHERE org_id = $1 AND (lower(name) = lower($2)${extra})`, [orgId, name]);
  if (!r.rows[0]) {
    const names = await db.query<{ name: string }>(`SELECT name FROM ${table} WHERE org_id = $1 ORDER BY name LIMIT 15`, [orgId]);
    const label = table.slice(0, -1);
    throw new SupplyError(`No ${label} named "${name}" in your company. Known: ${names.rows.map((x) => x.name).join(", ") || "none yet"}.`);
  }
  return r.rows[0].id;
}

// ───────────── Catalog aur stock ─────────────

export type StockRow = {
  sku: string;
  name: string;
  category: string;
  onHand: number;
  reserved: number;
  available: number;
  onOrder: number;
  reorderPoint: number;
  unitCost: number;
  low: boolean;
  /** Forecast: pichhle 90 din (ya product ki umar, kam az kam 7 din) mein roz ki ausat installation. */
  dailyUsage: number;
  /** available ÷ dailyUsage, poore din. null = koi use nahi hua (khatam hone ka andaza nahi). */
  daysOfCover: number | null;
  /** Aaj + daysOfCover (Pakistan ki tareekh). */
  stockoutDate: string | null;
  /** Preferred vendor ka lead time: is se kam din bache hon to aaj mangwaya maal bhi der se pohanchega. */
  leadTimeDays: number | null;
  /** critical = lead time se pehle khatam; soon = 14 din ke andar; ok; idle = koi use nahi. */
  runway: "critical" | "soon" | "ok" | "idle";
};

/** Forecast ka window: pichhle itne din ki installations se roz ki ausat. */
export const USAGE_WINDOW_DAYS = 90;

const DAY_MS = 86_400_000;
const pkDate = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(new Date(ms));

/** Roz ki ausat se din aur khatam hone ki tareekh, aur woh vendor ke lead time ke muqable mein kitna khatarnak hai. */
export function forecast(available: number, onOrder: number, dailyUsage: number, leadTimeDays: number | null, now = Date.now()) {
  if (dailyUsage <= 0) return { daysOfCover: null, stockoutDate: null, runway: "idle" as const };
  const daysOfCover = Math.max(0, Math.floor(available / dailyUsage));
  // Jo raaste mein hai woh lead time ke andar aa jayega: critical tabhi jab us ke saath bhi lead time se pehle khatam ho.
  const coverWithIncoming = Math.floor((available + onOrder) / dailyUsage);
  const runway = coverWithIncoming < (leadTimeDays ?? 7) ? ("critical" as const) : daysOfCover <= 14 ? ("soon" as const) : ("ok" as const);
  return { daysOfCover, stockoutDate: pkDate(now + daysOfCover * DAY_MS), runway };
}

/** Stock on hand (movements ka jor), jobs ke liye reserved, raaste mein (PO bheja, abhi deliver nahi), aur forecast. */
export async function stockLevels(ctx: Ctx, opts: { lowOnly?: boolean; category?: string; search?: string } = {}, now = Date.now()): Promise<StockRow[]> {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{ sku: string; name: string; category: string; on_hand: number; reserved: number; on_order: number; reorder_point: number; unit_cost: string; used: number; age_days: number; lead: number | null }>(
      `SELECT s.sku, s.name, s.category, s.on_hand, s.reorder_point, s.unit_cost,
              coalesce((SELECT sum(j.quantity) FROM jobs j WHERE j.org_id = s.org_id AND j.product_id = s.product_id AND j.status IN ('open', 'scheduled')), 0)::int AS reserved,
              coalesce((SELECT sum(l.quantity) FROM request_lines l
                          JOIN purchase_orders po ON po.org_id = l.org_id AND po.request_id = l.request_id AND po.status = 'sent'
                         WHERE l.org_id = s.org_id AND l.product_id = s.product_id), 0)::int AS on_order,
              coalesce((SELECT -sum(m.qty_delta) FROM stock_movements m
                         WHERE m.org_id = s.org_id AND m.product_id = s.product_id AND m.reason = 'installation'
                           AND m.at > now() - make_interval(days => $4)), 0)::int AS used,
              coalesce((SELECT extract(epoch FROM now() - min(m.at)) / 86400 FROM stock_movements m WHERE m.org_id = s.org_id AND m.product_id = s.product_id), 0)::float8 AS age_days,
              (SELECT v.lead_time_days FROM products p JOIN vendors v ON v.org_id = p.org_id AND v.vendor_id = p.preferred_vendor_id
                WHERE p.org_id = s.org_id AND p.product_id = s.product_id) AS lead
         FROM stock_levels s
        WHERE s.org_id = $1 AND ($2::text IS NULL OR s.category = $2) AND ($3::text IS NULL OR s.name ILIKE '%' || $3 || '%' OR s.sku ILIKE '%' || $3 || '%')
        ORDER BY s.category, s.name LIMIT 200`,
      [ctx.orgId, opts.category ?? null, opts.search ?? null, USAGE_WINDOW_DAYS],
    );
    const rows = r.rows.map((x): StockRow => {
      const available = x.on_hand - x.reserved;
      // Naya product: 90 din ki jagah us ki umar se taqseem (warna use kam dikhta), lekin kam az kam 7 din (ek din ka shor na bane).
      const window = Math.min(USAGE_WINDOW_DAYS, Math.max(7, x.age_days));
      const dailyUsage = Math.round((x.used / window) * 100) / 100;
      return {
        sku: x.sku,
        name: x.name,
        category: x.category,
        onHand: x.on_hand,
        reserved: x.reserved,
        available,
        onOrder: x.on_order,
        reorderPoint: x.reorder_point,
        unitCost: money(x.unit_cost),
        low: available + x.on_order <= x.reorder_point,
        dailyUsage,
        leadTimeDays: x.lead,
        ...forecast(available, x.on_order, dailyUsage, x.lead, now),
      };
    });
    return opts.lowOnly ? rows.filter((x) => x.low) : rows;
  });
}

// ───────────── Stock counts aur write-offs ─────────────

export type Adjustment = { sku: string; product: string; kind: "count" | "write_off"; before: number; after: number; delta: number; reserved: number };

/**
 * Stock ko haqeeqat ke mutabiq: count = gina hua on-hand (farq ek movement), write_off = itna maal kam (toota, chori).
 * Movements sirf likhe jaate hain, is liye har tabdeeli kis ne aur kyun ke saath tareekh mein rehti hai.
 * Isi product ke jobs/adjustments ek ke baad ek (advisory lock), taake ginti ke beech koi aur stock na badle.
 */
export async function adjustStock(ctx: TenantContext, input: { product: string; kind: "count" | "write_off"; quantity: number; note: string }): Promise<Adjustment> {
  return forTenant(ctx, async (db) => {
    const productId = await idByName(db, ctx.orgId, "products", "product_id", input.product);
    await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${ctx.orgId}:stock:${productId}`]);
    const a = await db.query<{ sku: string; name: string; on_hand: number; reserved: number }>(
      `SELECT s.sku, s.name, s.on_hand,
              coalesce((SELECT sum(quantity) FROM jobs WHERE org_id = $1 AND product_id = $2 AND status IN ('open', 'scheduled')), 0)::int AS reserved
         FROM stock_levels s WHERE s.org_id = $1 AND s.product_id = $2`,
      [ctx.orgId, productId],
    );
    const { sku, name, on_hand: before, reserved } = a.rows[0];
    const delta = input.kind === "count" ? input.quantity - before : -input.quantity;
    if (delta === 0) throw new SupplyError(`The count matches: ${name} already shows ${before} on hand. Nothing was changed.`);
    if (before + delta < 0) throw new SupplyError(`Can't write off ${input.quantity} × ${name}: only ${before} on hand. Use kind "count" with the number you counted instead.`);
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, qty_delta, reason, recorded_by, note) VALUES ($1, $2, $3, $4, $5, $6)`,
      [ctx.orgId, productId, delta, input.kind, ctx.userId, input.note],
    );
    return { sku, product: name, kind: input.kind, before, after: before + delta, delta, reserved };
  });
}

export type Movement = { at: string; reason: string; delta: number; ref: string | null; note: string | null; byYou: boolean };

/** Ek product ki stock history, naye pehle: delivery, installation, count, write-off. note untrusted text hai. */
export async function stockHistory(ctx: TenantContext, product: string, limit: number) {
  return forTenant(ctx, async (db) => {
    const productId = await idByName(db, ctx.orgId, "products", "product_id", product);
    const p = await db.query<{ sku: string; name: string; on_hand: number }>(`SELECT sku, name, on_hand FROM stock_levels WHERE org_id = $1 AND product_id = $2`, [ctx.orgId, productId]);
    const m = await db.query<{ at: Date; reason: string; qty_delta: number; ref: string | null; note: string | null; recorded_by: string | null }>(
      `SELECT at, reason, qty_delta, ref, note, recorded_by FROM stock_movements WHERE org_id = $1 AND product_id = $2 ORDER BY at DESC, movement_id DESC LIMIT $3`,
      [ctx.orgId, productId, limit],
    );
    return {
      sku: p.rows[0].sku,
      product: p.rows[0].name,
      onHand: p.rows[0].on_hand,
      // Doosre users ke ids model ko nahi dikhate: sirf "aap ne" ya nahi.
      movements: m.rows.map((x): Movement => ({ at: iso(x.at)!, reason: x.reason, delta: x.qty_delta, ref: x.ref, note: x.note, byYou: x.recorded_by === ctx.userId })),
    };
  });
}

export async function listVendors(ctx: Ctx) {
  return forTenant(ctx, async (db) =>
    (await db.query<{ name: string; email: string | null; country: string; lead_time_days: number; notes: string | null }>(
      `SELECT name, email, country, lead_time_days, notes FROM vendors WHERE org_id = $1 ORDER BY name`,
      [ctx.orgId],
    )).rows.map((v) => ({ name: v.name, email: v.email, country: v.country, leadTimeDays: v.lead_time_days, notes: v.notes })),
  );
}

export async function listTechnicians(ctx: Ctx) {
  return forTenant(ctx, async (db) =>
    (await db.query<{ name: string; skill: string; active: boolean }>(`SELECT name, skill, active FROM technicians WHERE org_id = $1 ORDER BY name`, [ctx.orgId])).rows,
  );
}

/** Is mahine (Pakistan ka waqt) har department ka budget, kharch (bheje gaye POs) aur baqi. */
export async function budgets(db: Client, orgId: string, departmentId?: number) {
  const r = await db.query<{ name: string; monthly_budget: string; spent: string }>(
    `SELECT d.name, d.monthly_budget,
            coalesce((SELECT sum(l.quantity * l.unit_cost) FROM purchase_orders po
                        JOIN purchase_requests pr ON pr.org_id = po.org_id AND pr.request_id = po.request_id
                        JOIN request_lines l ON l.org_id = po.org_id AND l.request_id = po.request_id
                       WHERE po.org_id = d.org_id AND pr.department_id = d.department_id AND po.status <> 'cancelled'
                         AND date_trunc('month', po.ordered_at AT TIME ZONE 'Asia/Karachi') = date_trunc('month', now() AT TIME ZONE 'Asia/Karachi')), 0) AS spent
       FROM departments d WHERE d.org_id = $1 AND ($2::int IS NULL OR d.department_id = $2) ORDER BY d.name`,
    [orgId, departmentId ?? null],
  );
  return r.rows.map((d) => ({ department: d.name, budget: money(d.monthly_budget), spent: money(d.spent), remaining: money(Number(d.monthly_budget) - Number(d.spent)) }));
}
export const listBudgets = (ctx: Ctx) => forTenant(ctx, (db) => budgets(db, ctx.orgId));

// ───────────── 1. Buy ─────────────

export type RequestInput = { department: string; vendor: string; lines: { product: string; quantity: number }[]; neededBy?: string; note?: string };

/** Request + lines (aaj ki qeemat par) + approval chain. Total finance threshold se upar ho to doosra step finance ka. */
export async function createRequest(ctx: TenantContext, input: RequestInput, financeThreshold: number) {
  if (input.lines.length === 0) throw new SupplyError("A purchase request needs at least one product line.");
  return forTenant(ctx, async (db) => {
    const departmentId = await idByName(db, ctx.orgId, "departments", "department_id", input.department);
    const vendorId = await idByName(db, ctx.orgId, "vendors", "vendor_id", input.vendor);
    const lines: { productId: number; quantity: number; unitCost: number }[] = [];
    for (const l of input.lines) {
      const productId = await idByName(db, ctx.orgId, "products", "product_id", l.product);
      if (lines.some((x) => x.productId === productId)) throw new SupplyError(`"${l.product}" appears twice. Combine it into one line.`);
      const cost = await db.query<{ unit_cost: string }>(`SELECT unit_cost FROM products WHERE org_id = $1 AND product_id = $2`, [ctx.orgId, productId]);
      lines.push({ productId, quantity: l.quantity, unitCost: money(cost.rows[0].unit_cost) });
    }
    const total = money(lines.reduce((s, l) => s + l.quantity * l.unitCost, 0));
    const requestId = crypto.randomUUID();
    const requestNo = await nextNo(db, ctx.orgId, "PR", "purchase_requests", "request_no");
    await db.query(
      `INSERT INTO purchase_requests (org_id, request_id, request_no, department_id, vendor_id, requested_by, note, needed_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [ctx.orgId, requestId, requestNo, departmentId, vendorId, ctx.userId, input.note ?? null, input.neededBy ?? null],
    );
    let n = 1;
    for (const l of lines) {
      await db.query(`INSERT INTO request_lines (org_id, request_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)`, [ctx.orgId, requestId, n++, l.productId, l.quantity, l.unitCost]);
    }
    const chain: ("manager" | "finance")[] = total > financeThreshold ? ["manager", "finance"] : ["manager"];
    for (const [i, role] of chain.entries()) {
      await db.query(`INSERT INTO approvals (org_id, request_id, step_no, approver_role, status) VALUES ($1, $2, $3, $4, $5)`, [ctx.orgId, requestId, i + 1, role, i === 0 ? "waiting" : "queued"]);
    }
    return { requestId, requestNo, total, chain };
  });
}

export type RequestDetail = {
  requestId: string;
  requestNo: string;
  status: string;
  reason: string | null;
  department: string;
  vendor: string;
  requestedBy: string;
  note: string | null;
  neededBy: string | null;
  createdAt: string;
  total: number;
  lines: { product: string; sku: string; quantity: number; unitCost: number; amount: number }[];
  approvals: { step: number; role: string; status: string; decidedBy: string | null; decidedAt: string | null; comment: string | null; reminded: boolean }[];
  po: { poNo: string; status: string; orderedAt: string } | null;
  budget: { department: string; budget: number; spent: number; remaining: number } | null;
};

/** PR-0001, ya request id (uuid). Doosri company ki request yahan "nahi mili" hai (RLS). */
export async function requestDetail(ctx: Ctx, ref: string): Promise<RequestDetail | null> {
  return forTenant(ctx, async (db) => {
    const byId = /^[0-9a-f-]{36}$/i.test(ref);
    const r = await db.query<{ request_id: string; request_no: string; status: string; reason: string | null; department: string; department_id: number; vendor: string; requested_by: string; note: string | null; needed_by: string | null; created_at: Date }>(
      `SELECT pr.request_id, pr.request_no, pr.status, pr.reason, d.name AS department, d.department_id, v.name AS vendor, pr.requested_by, pr.note,
              to_char(pr.needed_by, 'YYYY-MM-DD') AS needed_by, pr.created_at
         FROM purchase_requests pr
         JOIN departments d ON d.org_id = pr.org_id AND d.department_id = pr.department_id
         JOIN vendors v ON v.org_id = pr.org_id AND v.vendor_id = pr.vendor_id
        WHERE pr.org_id = $1 AND ${byId ? "pr.request_id = $2::uuid" : "upper(pr.request_no) = upper($2)"}`,
      [ctx.orgId, ref],
    );
    const h = r.rows[0];
    if (!h) return null;
    const lines = await db.query<{ product: string; sku: string; quantity: number; unit_cost: string }>(
      `SELECT p.name AS product, p.sku, l.quantity, l.unit_cost FROM request_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
        WHERE l.org_id = $1 AND l.request_id = $2 ORDER BY l.line_no`,
      [ctx.orgId, h.request_id],
    );
    const approvals = await db.query<{ step_no: number; approver_role: string; status: string; decided_by: string | null; decided_at: Date | null; comment: string | null; reminded: boolean }>(
      `SELECT step_no, approver_role, status, decided_by, decided_at, comment, reminded FROM approvals WHERE org_id = $1 AND request_id = $2 ORDER BY step_no`,
      [ctx.orgId, h.request_id],
    );
    const po = await db.query<{ po_no: string; status: string; ordered_at: Date }>(`SELECT po_no, status, ordered_at FROM purchase_orders WHERE org_id = $1 AND request_id = $2`, [ctx.orgId, h.request_id]);
    const ls = lines.rows.map((l) => ({ product: l.product, sku: l.sku, quantity: l.quantity, unitCost: money(l.unit_cost), amount: money(l.quantity * Number(l.unit_cost)) }));
    return {
      requestId: h.request_id,
      requestNo: h.request_no,
      status: h.status,
      reason: h.reason,
      department: h.department,
      vendor: h.vendor,
      requestedBy: h.requested_by,
      note: h.note,
      neededBy: h.needed_by,
      createdAt: iso(h.created_at)!,
      total: money(ls.reduce((s, l) => s + l.amount, 0)),
      lines: ls,
      approvals: approvals.rows.map((a) => ({ step: a.step_no, role: a.approver_role, status: a.status, decidedBy: a.decided_by, decidedAt: iso(a.decided_at), comment: a.comment, reminded: a.reminded })),
      po: po.rows[0] ? { poNo: po.rows[0].po_no, status: po.rows[0].status, orderedAt: iso(po.rows[0].ordered_at)! } : null,
      budget: (await budgets(db, ctx.orgId, h.department_id))[0] ?? null,
    };
  });
}

export async function listRequests(ctx: Ctx, opts: { status?: string; waitingFor?: "manager" | "finance"; limit: number }) {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{ request_no: string; status: string; department: string; vendor: string; total: string; created_at: Date; waiting_for: string | null }>(
      `SELECT pr.request_no, pr.status, d.name AS department, v.name AS vendor, pr.created_at,
              (SELECT sum(l.quantity * l.unit_cost) FROM request_lines l WHERE l.org_id = pr.org_id AND l.request_id = pr.request_id) AS total,
              (SELECT a.approver_role FROM approvals a WHERE a.org_id = pr.org_id AND a.request_id = pr.request_id AND a.status = 'waiting') AS waiting_for
         FROM purchase_requests pr
         JOIN departments d ON d.org_id = pr.org_id AND d.department_id = pr.department_id
         JOIN vendors v ON v.org_id = pr.org_id AND v.vendor_id = pr.vendor_id
        WHERE pr.org_id = $1 AND ($2::text IS NULL OR pr.status = $2)
        ORDER BY pr.created_at DESC LIMIT 100`,
      [ctx.orgId, opts.status ?? null],
    );
    return r.rows
      .map((x) => ({ requestNo: x.request_no, status: x.status, department: x.department, vendor: x.vendor, total: money(x.total), createdAt: iso(x.created_at)!, waitingFor: x.waiting_for }))
      .filter((x) => !opts.waitingFor || x.waitingFor === opts.waitingFor)
      .slice(0, opts.limit);
  });
}

/**
 * Approver ka faisla, sirf us step par jo ABHI waiting hai aur jis ka role caller ke paas hai. Requester apni request
 * approve nahi kar sakta (segregation of duties). UPDATE ... WHERE status = 'waiting': do faisle ek saath aayein to ek hi lagta hai.
 * Workflow ko event baad mein tool bhejta hai; Workflow approver ka role dobara D1 se dekhta hai.
 */
export async function decide(ctx: TenantContext, ref: string, approve: boolean, comment: string | undefined) {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{ request_id: string; request_no: string; requested_by: string; step_no: number; approver_role: string }>(
      `SELECT pr.request_id, pr.request_no, pr.requested_by, a.step_no, a.approver_role
         FROM purchase_requests pr JOIN approvals a ON a.org_id = pr.org_id AND a.request_id = pr.request_id AND a.status = 'waiting'
        WHERE pr.org_id = $1 AND pr.status = 'pending' AND (upper(pr.request_no) = upper($2) OR pr.request_id::text = $2)`,
      [ctx.orgId, ref],
    );
    const w = r.rows[0];
    if (!w) throw new SupplyError(`${ref} has no step waiting for a decision (it may be decided already, or not exist in your company). Check it with show_purchase_request.`);
    if (w.approver_role !== ctx.role) throw new SupplyError(`${w.request_no} is waiting for ${w.approver_role} approval (step ${w.step_no}); your role is ${ctx.role}. Nothing was changed.`);
    if (w.requested_by === ctx.userId) throw new SupplyError(`You raised ${w.request_no}, so you can't approve or reject it. Another ${w.approver_role} must decide.`);
    const u = await db.query(
      `UPDATE approvals SET status = $4, decided_by = $5, decided_at = now(), comment = $6 WHERE org_id = $1 AND request_id = $2 AND step_no = $3 AND status = 'waiting'`,
      [ctx.orgId, w.request_id, w.step_no, approve ? "approved" : "rejected", ctx.userId, comment ?? null],
    );
    if (u.rowCount === 0) throw new SupplyError(`Someone else just decided step ${w.step_no} of ${w.request_no}. Check it with show_purchase_request.`);
    return { requestId: w.request_id, requestNo: w.request_no, step: w.step_no };
  });
}

// ───────────── Workflow ke qadam (src/approval-workflow.ts) ─────────────

export async function setRequestStatus(t: Tenant, requestId: string, status: "approved" | "rejected" | "expired" | "refused", reason: string | null) {
  await forTenant(t, (db) =>
    db.query(`UPDATE purchase_requests SET status = $3, reason = $4, decided_at = now() WHERE org_id = $1 AND request_id = $2 AND status = 'pending'`, [t.orgId, requestId, status, reason]),
  );
}

export async function approvalState(t: Tenant, requestId: string) {
  return forTenant(t, async (db) => {
    const h = await db.query<{ requested_by: string; status: string; request_no: string }>(`SELECT requested_by, status, request_no FROM purchase_requests WHERE org_id = $1 AND request_id = $2`, [t.orgId, requestId]);
    const a = await db.query<{ step_no: number; approver_role: "manager" | "finance"; status: string; decided_by: string | null }>(
      `SELECT step_no, approver_role, status, decided_by FROM approvals WHERE org_id = $1 AND request_id = $2 ORDER BY step_no`,
      [t.orgId, requestId],
    );
    return { request: h.rows[0] ?? null, steps: a.rows };
  });
}

export async function openStep(t: Tenant, requestId: string, step: number) {
  await forTenant(t, (db) => db.query(`UPDATE approvals SET status = 'waiting' WHERE org_id = $1 AND request_id = $2 AND step_no = $3 AND status = 'queued'`, [t.orgId, requestId, step]));
}
export async function markReminded(t: Tenant, requestId: string, step: number) {
  await forTenant(t, (db) => db.query(`UPDATE approvals SET reminded = true WHERE org_id = $1 AND request_id = $2 AND step_no = $3`, [t.orgId, requestId, step]));
}
export async function expireStep(t: Tenant, requestId: string, step: number) {
  await forTenant(t, (db) => db.query(`UPDATE approvals SET status = 'expired' WHERE org_id = $1 AND request_id = $2 AND step_no = $3 AND status = 'waiting'`, [t.orgId, requestId, step]));
}

/**
 * Sab approvals ke baad: budget dekho aur PO + shipment banao, ek transaction mein. Department ki row FOR UPDATE:
 * do requests ek saath aayein to ek ke baad ek, taake dono milkar budget paar na kar sakein. Dobara chale to wahi PO (idempotent).
 */
export async function placeOrder(t: Tenant, requestId: string): Promise<{ ok: true; poNo: string; total: number; eta: string; vendor: string } | { ok: false; reason: string }> {
  return forTenant(t, async (db) => {
    const existing = await db.query<{ po_no: string }>(`SELECT po_no FROM purchase_orders WHERE org_id = $1 AND request_id = $2`, [t.orgId, requestId]);
    const h = await db.query<{ department_id: number; vendor: string; lead: number; total: string; request_no: string }>(
      `SELECT pr.department_id, v.name AS vendor, v.lead_time_days AS lead, pr.request_no,
              (SELECT sum(l.quantity * l.unit_cost) FROM request_lines l WHERE l.org_id = pr.org_id AND l.request_id = pr.request_id) AS total
         FROM purchase_requests pr JOIN vendors v ON v.org_id = pr.org_id AND v.vendor_id = pr.vendor_id
        WHERE pr.org_id = $1 AND pr.request_id = $2`,
      [t.orgId, requestId],
    );
    const r = h.rows[0];
    const total = money(r.total);
    if (existing.rows[0]) {
      const eta = await db.query<{ eta: string }>(`SELECT to_char(s.eta, 'YYYY-MM-DD') AS eta FROM shipments s JOIN purchase_orders po USING (org_id, po_id) WHERE s.org_id = $1 AND po.request_id = $2`, [t.orgId, requestId]);
      return { ok: true, poNo: existing.rows[0].po_no, total, eta: eta.rows[0].eta, vendor: r.vendor };
    }
    await db.query(`SELECT 1 FROM departments WHERE org_id = $1 AND department_id = $2 FOR UPDATE`, [t.orgId, r.department_id]);
    const b = (await budgets(db, t.orgId, r.department_id))[0];
    if (total > b.remaining) {
      await db.query(`UPDATE purchase_requests SET status = 'refused', reason = $3, decided_at = now() WHERE org_id = $1 AND request_id = $2 AND status = 'pending'`, [
        t.orgId,
        requestId,
        `Over budget: ${b.department} has ${b.remaining} left this month and this request is ${total}.`,
      ]);
      return { ok: false, reason: `Over budget: ${b.department} has ${b.remaining} left this month, and ${r.request_no} needs ${total}.` };
    }
    const poNo = await nextNo(db, t.orgId, "PO", "purchase_orders", "po_no");
    const po = await db.query<{ po_id: number }>(`INSERT INTO purchase_orders (org_id, request_id, po_no) VALUES ($1, $2, $3) RETURNING po_id`, [t.orgId, requestId, poNo]);
    const s = await db.query<{ shipment_id: number; eta: string }>(
      `INSERT INTO shipments (org_id, po_id, eta) VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Karachi')::date + $3::int) RETURNING shipment_id, to_char(eta, 'YYYY-MM-DD') AS eta`,
      [t.orgId, po.rows[0].po_id, r.lead],
    );
    await db.query(`INSERT INTO shipment_updates (org_id, shipment_id, seq, status, recorded_by) VALUES ($1, $2, 1, 'ordered', 'system')`, [t.orgId, s.rows[0].shipment_id]);
    await db.query(`UPDATE purchase_requests SET status = 'approved', decided_at = now() WHERE org_id = $1 AND request_id = $2`, [t.orgId, requestId]);
    return { ok: true, poNo, total, eta: s.rows[0].eta, vendor: r.vendor };
  });
}

// ───────────── 2. Ship ─────────────

export const SHIPMENT_STATUSES = ["ordered", "in_transit", "customs", "delayed", "delivered"] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

export type ShipmentDetail = {
  poNo: string;
  requestNo: string;
  requestId: string;
  vendor: string;
  carrier: string | null;
  containerNo: string | null;
  eta: string;
  status: ShipmentStatus;
  daysLate: number;
  lines: { product: string; quantity: number }[];
  updates: { seq: number; status: ShipmentStatus; location: string | null; note: string | null; at: string }[];
};

export async function shipmentDetail(ctx: Ctx, poNo: string): Promise<ShipmentDetail | null> {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{ shipment_id: number; po_no: string; request_no: string; request_id: string; vendor: string; carrier: string | null; container_no: string | null; eta: string; status: ShipmentStatus; days_late: number }>(
      `SELECT s.shipment_id, po.po_no, pr.request_no, pr.request_id, v.name AS vendor, s.carrier, s.container_no, to_char(s.eta, 'YYYY-MM-DD') AS eta, s.status,
              greatest(0, (now() AT TIME ZONE 'Asia/Karachi')::date - s.eta)::int AS days_late
         FROM shipments s
         JOIN purchase_orders po ON po.org_id = s.org_id AND po.po_id = s.po_id
         JOIN purchase_requests pr ON pr.org_id = po.org_id AND pr.request_id = po.request_id
         JOIN vendors v ON v.org_id = pr.org_id AND v.vendor_id = pr.vendor_id
        WHERE s.org_id = $1 AND (upper(po.po_no) = upper($2) OR upper(s.container_no) = upper($2))`,
      [ctx.orgId, poNo],
    );
    const s = r.rows[0];
    if (!s) return null;
    const lines = await db.query<{ product: string; quantity: number }>(
      `SELECT p.name AS product, l.quantity FROM request_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id WHERE l.org_id = $1 AND l.request_id = $2 ORDER BY l.line_no`,
      [ctx.orgId, s.request_id],
    );
    const ups = await db.query<{ seq: number; status: ShipmentStatus; location: string | null; note: string | null; at: Date }>(
      `SELECT seq, status, location, note, at FROM shipment_updates WHERE org_id = $1 AND shipment_id = $2 ORDER BY seq`,
      [ctx.orgId, s.shipment_id],
    );
    return {
      poNo: s.po_no,
      requestNo: s.request_no,
      requestId: s.request_id,
      vendor: s.vendor,
      carrier: s.carrier,
      containerNo: s.container_no,
      eta: s.eta,
      status: s.status,
      daysLate: s.status === "delivered" ? 0 : s.days_late,
      lines: lines.rows,
      updates: ups.rows.map((u) => ({ seq: u.seq, status: u.status, location: u.location, note: u.note, at: iso(u.at)! })),
    };
  });
}

export async function listShipments(ctx: Ctx, opts: { openOnly: boolean }) {
  return forTenant(ctx, async (db) =>
    (await db.query<{ po_no: string; vendor: string; status: ShipmentStatus; eta: string; container_no: string | null }>(
      `SELECT po.po_no, v.name AS vendor, s.status, to_char(s.eta, 'YYYY-MM-DD') AS eta, s.container_no
         FROM shipments s JOIN purchase_orders po ON po.org_id = s.org_id AND po.po_id = s.po_id
         JOIN purchase_requests pr ON pr.org_id = po.org_id AND pr.request_id = po.request_id
         JOIN vendors v ON v.org_id = pr.org_id AND v.vendor_id = pr.vendor_id
        WHERE s.org_id = $1 AND (NOT $2 OR s.status <> 'delivered') ORDER BY s.eta LIMIT 100`,
      [ctx.orgId, opts.openOnly],
    )).rows.map((x) => ({ poNo: x.po_no, vendor: x.vendor, status: x.status, eta: x.eta, containerNo: x.container_no })),
  );
}

/** Naya milestone. "delivered" yahan nahi (woh receive_shipment hai, jo stock bhi badalta hai). */
export async function addShipmentUpdate(ctx: TenantContext, poNo: string, u: { status: Exclude<ShipmentStatus, "delivered" | "ordered">; location?: string; note?: string; carrier?: string; containerNo?: string; eta?: string }) {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{ shipment_id: number; status: string; eta: string }>(
      `SELECT s.shipment_id, s.status, to_char(s.eta, 'YYYY-MM-DD') AS eta FROM shipments s JOIN purchase_orders po ON po.org_id = s.org_id AND po.po_id = s.po_id
        WHERE s.org_id = $1 AND upper(po.po_no) = upper($2) FOR UPDATE OF s`,
      [ctx.orgId, poNo],
    );
    const s = r.rows[0];
    if (!s) throw new SupplyError(`No shipment for ${poNo} in your company. List them with list_shipments.`);
    if (s.status === "delivered") throw new SupplyError(`${poNo} is already delivered; it can't be updated.`);
    const seq = await db.query<{ n: number }>(`SELECT coalesce(max(seq), 0) + 1 AS n FROM shipment_updates WHERE org_id = $1 AND shipment_id = $2`, [ctx.orgId, s.shipment_id]);
    await db.query(`INSERT INTO shipment_updates (org_id, shipment_id, seq, status, location, note, recorded_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
      ctx.orgId,
      s.shipment_id,
      seq.rows[0].n,
      u.status,
      u.location ?? null,
      u.note ?? null,
      ctx.userId,
    ]);
    await db.query(
      `UPDATE shipments SET status = $3, carrier = coalesce($4, carrier), container_no = coalesce($5, container_no), eta = coalesce($6::date, eta) WHERE org_id = $1 AND shipment_id = $2`,
      [ctx.orgId, s.shipment_id, u.status, u.carrier ?? null, u.containerNo ?? null, u.eta ?? null],
    );
    return { previousEta: s.eta, eta: u.eta ?? s.eta };
  });
}

/**
 * Maal pohancha: shipment + PO "delivered", aur har line ka stock movement (ref = PO number). Unique index ki wajah se
 * dobara chalane par stock dobara nahi barhta. Sab ek transaction mein.
 */
export async function receiveShipment(ctx: TenantContext, poNo: string) {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{ shipment_id: number; status: string; po_id: number; po_no: string; request_id: string }>(
      `SELECT s.shipment_id, s.status, po.po_id, po.po_no, po.request_id FROM shipments s JOIN purchase_orders po ON po.org_id = s.org_id AND po.po_id = s.po_id
        WHERE s.org_id = $1 AND upper(po.po_no) = upper($2) FOR UPDATE OF s`,
      [ctx.orgId, poNo],
    );
    const s = r.rows[0];
    if (!s) throw new SupplyError(`No shipment for ${poNo} in your company. List them with list_shipments.`);
    if (s.status === "delivered") throw new SupplyError(`${s.po_no} was already received. Stock was added then, so nothing changed now.`);
    const lines = await db.query<{ product_id: number; product: string; quantity: number }>(
      `SELECT l.product_id, p.name AS product, l.quantity FROM request_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id WHERE l.org_id = $1 AND l.request_id = $2`,
      [ctx.orgId, s.request_id],
    );
    for (const l of lines.rows) {
      await db.query(`INSERT INTO stock_movements (org_id, product_id, qty_delta, reason, ref) VALUES ($1, $2, $3, 'delivery', $4)`, [ctx.orgId, l.product_id, l.quantity, s.po_no]);
    }
    const seq = await db.query<{ n: number }>(`SELECT coalesce(max(seq), 0) + 1 AS n FROM shipment_updates WHERE org_id = $1 AND shipment_id = $2`, [ctx.orgId, s.shipment_id]);
    await db.query(`INSERT INTO shipment_updates (org_id, shipment_id, seq, status, location, recorded_by) VALUES ($1, $2, $3, 'delivered', 'Warehouse', $4)`, [ctx.orgId, s.shipment_id, seq.rows[0].n, ctx.userId]);
    await db.query(`UPDATE shipments SET status = 'delivered' WHERE org_id = $1 AND shipment_id = $2`, [ctx.orgId, s.shipment_id]);
    await db.query(`UPDATE purchase_orders SET status = 'delivered' WHERE org_id = $1 AND po_id = $2`, [ctx.orgId, s.po_id]);
    return { poNo: s.po_no, requestId: s.request_id, lines: lines.rows.map((l) => ({ product: l.product, quantity: l.quantity })) };
  });
}

// ───────────── 3. Install ─────────────

export type JobRow = {
  jobNo: string;
  customer: string;
  area: string;
  product: string;
  quantity: number;
  technician: string | null;
  start: string | null;
  end: string | null;
  slaDue: string;
  status: string;
  note: string | null;
  slaRisk: "ok" | "at_risk" | "breached" | "met" | "missed";
};

const JOB_SELECT = `SELECT j.job_no, j.customer_name, j.area, p.name AS product, j.quantity, t.name AS technician, lower(j.slot) AS start, upper(j.slot) AS "end",
       j.sla_due, j.status, j.note, j.completed_at
  FROM jobs j JOIN products p ON p.org_id = j.org_id AND p.product_id = j.product_id
  LEFT JOIN technicians t ON t.org_id = j.org_id AND t.technician_id = j.technician_id`;
type JobDb = { job_no: string; customer_name: string; area: string; product: string; quantity: number; technician: string | null; start: Date | null; end: Date | null; sla_due: Date; status: string; note: string | null; completed_at: Date | null };

export function slaRisk(j: { status: string; sla_due: Date; end: Date | null; completed_at: Date | null }, now = Date.now()): JobRow["slaRisk"] {
  const due = new Date(j.sla_due).getTime();
  if (j.status === "done") return j.completed_at && new Date(j.completed_at).getTime() <= due ? "met" : "missed";
  if (j.status === "cancelled") return "ok";
  if (now > due) return "breached";
  // Slot SLA ke baad khatam hota hai, ya abhi tak schedule nahi aur 12 ghante se kam bache: khatre mein.
  if ((j.end && new Date(j.end).getTime() > due) || (!j.end && due - now < 12 * 3600_000)) return "at_risk";
  return "ok";
}
const toJob = (j: JobDb, now?: number): JobRow => ({
  jobNo: j.job_no,
  customer: j.customer_name,
  area: j.area,
  product: j.product,
  quantity: j.quantity,
  technician: j.technician,
  start: iso(j.start),
  end: iso(j.end),
  slaDue: iso(j.sla_due)!,
  status: j.status,
  note: j.note,
  slaRisk: slaRisk(j, now),
});

/** Naya installation job, sirf agar stock (on hand − doosre jobs ke liye reserved) kaafi ho. */
export async function createJob(ctx: TenantContext, input: { customer: string; area: string; product: string; quantity: number; note?: string }, slaHours: number) {
  return forTenant(ctx, async (db) => {
    const productId = await idByName(db, ctx.orgId, "products", "product_id", input.product);
    // Isi product ke jobs ek ke baad ek, taake do jobs ek hi stock ko reserve na kar lein.
    await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${ctx.orgId}:stock:${productId}`]);
    const a = await db.query<{ on_hand: number; reserved: number }>(
      `SELECT s.on_hand, coalesce((SELECT sum(quantity) FROM jobs WHERE org_id = $1 AND product_id = $2 AND status IN ('open', 'scheduled')), 0)::int AS reserved
         FROM stock_levels s WHERE s.org_id = $1 AND s.product_id = $2`,
      [ctx.orgId, productId],
    );
    const available = a.rows[0].on_hand - a.rows[0].reserved;
    if (available < input.quantity) throw new SupplyError(`Not enough ${input.product} in stock: ${available} available (on hand minus other jobs). Raise a purchase request, or lower the quantity.`);
    const jobNo = await nextNo(db, ctx.orgId, "JOB", "jobs", "job_no");
    await db.query(
      `INSERT INTO jobs (org_id, job_no, customer_name, area, product_id, quantity, sla_due, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(hours => $7), $8, $9)`,
      [ctx.orgId, jobNo, input.customer, input.area, productId, input.quantity, slaHours, input.note ?? null, ctx.userId],
    );
    const j = await db.query<JobDb>(`${JOB_SELECT} WHERE j.org_id = $1 AND j.job_no = $2`, [ctx.orgId, jobNo]);
    return toJob(j.rows[0]);
  });
}

/**
 * Technician ko slot do. Double booking database ka EXCLUDE constraint rokta hai (do managers ek hi second mein bhi);
 * hum us error (23P01) ko saaf message mein badalte hain, takrane wale job ke saath.
 */
export async function scheduleJob(ctx: TenantContext, jobNo: string, technician: string, start: string, hours: number) {
  return forTenant(ctx, async (db) => {
    const techId = await idByName(db, ctx.orgId, "technicians", "technician_id", technician);
    const t = await db.query<{ active: boolean }>(`SELECT active FROM technicians WHERE org_id = $1 AND technician_id = $2`, [ctx.orgId, techId]);
    if (!t.rows[0].active) throw new SupplyError(`${technician} is marked inactive. Pick another technician.`);
    await db.query("SAVEPOINT book");
    try {
      const u = await db.query(
        `UPDATE jobs SET technician_id = $3, slot = tstzrange($4::timestamptz, $4::timestamptz + make_interval(hours => $5), '[)'), status = 'scheduled'
          WHERE org_id = $1 AND upper(job_no) = upper($2) AND status IN ('open', 'scheduled')`,
        [ctx.orgId, jobNo, techId, start, hours],
      );
      if (u.rowCount === 0) throw new SupplyError(`${jobNo} isn't open or scheduled in your company (it may be done or cancelled).`);
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT book");
      if ((err as { code?: string }).code === "23P01") {
        const c = await db.query<{ job_no: string; start: Date; end: Date }>(
          `SELECT job_no, lower(slot) AS start, upper(slot) AS "end" FROM jobs
            WHERE org_id = $1 AND technician_id = $2 AND status = 'scheduled' AND slot && tstzrange($3::timestamptz, $3::timestamptz + make_interval(hours => $4), '[)') LIMIT 1`,
          [ctx.orgId, techId, start, hours],
        );
        const x = c.rows[0];
        throw new SupplyError(`${technician} is already booked then${x ? ` (${x.job_no}, ${iso(x.start)} to ${iso(x.end)})` : ""}. Pick another time or technician.`);
      }
      throw err;
    }
    const j = await db.query<JobDb>(`${JOB_SELECT} WHERE j.org_id = $1 AND upper(j.job_no) = upper($2)`, [ctx.orgId, jobNo]);
    return toJob(j.rows[0]);
  });
}

/** Job mukammal: stock se nikalo (installation movement, ref = job number, ek hi dafa). */
export async function completeJob(ctx: TenantContext, jobNo: string) {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{ job_id: number; job_no: string; product_id: number; quantity: number; status: string }>(
      `SELECT job_id, job_no, product_id, quantity, status FROM jobs WHERE org_id = $1 AND upper(job_no) = upper($2) FOR UPDATE`,
      [ctx.orgId, jobNo],
    );
    const j = r.rows[0];
    if (!j) throw new SupplyError(`No job ${jobNo} in your company.`);
    if (j.status !== "scheduled") throw new SupplyError(`${j.job_no} is ${j.status}; only a scheduled job can be completed. Schedule it first with schedule_job.`);
    await db.query(`UPDATE jobs SET status = 'done', completed_at = now() WHERE org_id = $1 AND job_id = $2`, [ctx.orgId, j.job_id]);
    await db.query(`INSERT INTO stock_movements (org_id, product_id, qty_delta, reason, ref) VALUES ($1, $2, $3, 'installation', $4)`, [ctx.orgId, j.product_id, -j.quantity, j.job_no]);
    const out = await db.query<JobDb>(`${JOB_SELECT} WHERE j.org_id = $1 AND j.job_id = $2`, [ctx.orgId, j.job_id]);
    return toJob(out.rows[0]);
  });
}

export async function cancelJob(ctx: TenantContext, jobNo: string) {
  return forTenant(ctx, async (db) => {
    const u = await db.query<{ job_no: string }>(
      `UPDATE jobs SET status = 'cancelled', slot = NULL, technician_id = NULL WHERE org_id = $1 AND upper(job_no) = upper($2) AND status IN ('open', 'scheduled') RETURNING job_no`,
      [ctx.orgId, jobNo],
    );
    if (!u.rows[0]) throw new SupplyError(`${jobNo} isn't open or scheduled in your company, so there's nothing to cancel.`);
    return u.rows[0].job_no;
  });
}

/** Dispatch board: ek din (Pakistan ka waqt) ke har technician ke jobs, aur jo abhi schedule nahi hue. */
export async function dispatchBoard(ctx: Ctx, day: string, now = Date.now()) {
  return forTenant(ctx, async (db) => {
    const techs = await db.query<{ name: string; skill: string }>(`SELECT name, skill FROM technicians WHERE org_id = $1 AND active ORDER BY name`, [ctx.orgId]);
    const booked = await db.query<JobDb>(
      `${JOB_SELECT} WHERE j.org_id = $1 AND j.status IN ('scheduled', 'done')
          AND j.slot && tstzrange(($2::date)::timestamp AT TIME ZONE 'Asia/Karachi', ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Karachi', '[)')
        ORDER BY lower(j.slot)`,
      [ctx.orgId, day],
    );
    const open = await db.query<JobDb>(`${JOB_SELECT} WHERE j.org_id = $1 AND j.status = 'open' ORDER BY j.sla_due LIMIT 30`, [ctx.orgId]);
    const jobs = booked.rows.map((j) => toJob(j, now));
    return {
      day,
      technicians: techs.rows.map((t) => ({ name: t.name, skill: t.skill, jobs: jobs.filter((j) => j.technician === t.name) })),
      unscheduled: open.rows.map((j) => toJob(j, now)),
    };
  });
}

export async function listJobs(ctx: Ctx, opts: { status?: string; limit: number }, now = Date.now()) {
  return forTenant(ctx, async (db) =>
    (await db.query<JobDb>(`${JOB_SELECT} WHERE j.org_id = $1 AND ($2::text IS NULL OR j.status = $2) ORDER BY j.sla_due LIMIT $3`, [ctx.orgId, opts.status ?? null, opts.limit])).rows.map((j) =>
      toJob(j, now),
    ),
  );
}

// ───────────── Dashboard ─────────────

/** Ek nazar mein poori chain: Buy (budget, approvals), Ship (raaste mein, late), Stock (kam), Install (SLA). */
export async function supplyDashboard(ctx: Ctx, now = Date.now()) {
  return forTenant(ctx, async (db) => {
    const b = await budgets(db, ctx.orgId);
    const pending = await db.query<{ n: number; manager: number; finance: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE a.approver_role = 'manager')::int AS manager, count(*) FILTER (WHERE a.approver_role = 'finance')::int AS finance
         FROM purchase_requests pr JOIN approvals a ON a.org_id = pr.org_id AND a.request_id = pr.request_id AND a.status = 'waiting'
        WHERE pr.org_id = $1 AND pr.status = 'pending'`,
      [ctx.orgId],
    );
    const ships = await db.query<{ status: string; n: number; late: number }>(
      `SELECT status, count(*)::int AS n, count(*) FILTER (WHERE eta < (now() AT TIME ZONE 'Asia/Karachi')::date)::int AS late
         FROM shipments WHERE org_id = $1 AND status <> 'delivered' GROUP BY status`,
      [ctx.orgId],
    );
    const jobs = await db.query<JobDb>(`${JOB_SELECT} WHERE j.org_id = $1 AND (j.status IN ('open', 'scheduled') OR j.completed_at > now() - interval '30 days')`, [ctx.orgId]);
    const js = jobs.rows.map((j) => toJob(j, now));
    const done = js.filter((j) => j.status === "done");
    const stock = await stockLevels(ctx);
    const pipeline = SHIPMENT_STATUSES.filter((s) => s !== "delivered").map((s) => ({ status: s, count: ships.rows.find((x) => x.status === s)?.n ?? 0 }));
    return {
      budgets: b,
      spentThisMonth: money(b.reduce((s, x) => s + x.spent, 0)),
      budgetThisMonth: money(b.reduce((s, x) => s + x.budget, 0)),
      approvals: { waiting: pending.rows[0].n, manager: pending.rows[0].manager, finance: pending.rows[0].finance },
      shipments: { open: pipeline.reduce((s, p) => s + p.count, 0), late: ships.rows.reduce((s, x) => s + x.late, 0), pipeline },
      jobs: {
        open: js.filter((j) => j.status === "open").length,
        scheduled: js.filter((j) => j.status === "scheduled").length,
        atRisk: js.filter((j) => j.slaRisk === "at_risk").length,
        breached: js.filter((j) => j.slaRisk === "breached").length,
        slaMetPct: done.length ? Math.round((done.filter((j) => j.slaRisk === "met").length / done.length) * 100) : null,
        urgent: js.filter((j) => j.slaRisk === "at_risk" || j.slaRisk === "breached").slice(0, 5),
      },
      lowStock: stock.filter((s) => s.low).slice(0, 8),
      // Forecast: jo sab se pehle khatam honge (roz ke use se), chahe abhi reorder point se upar hon.
      runningOut: stock
        .filter((s) => s.runway === "critical" || s.runway === "soon")
        .sort((a, b) => (a.daysOfCover ?? 0) - (b.daysOfCover ?? 0))
        .slice(0, 5)
        .map((s) => ({ sku: s.sku, name: s.name, daysOfCover: s.daysOfCover, stockoutDate: s.stockoutDate, runway: s.runway, leadTimeDays: s.leadTimeDays })),
    };
  });
}

// ───────────── Smarter reordering ─────────────

export type ReorderGroup = {
  vendor: string | null;
  leadTimeDays: number | null;
  lines: {
    sku: string;
    name: string;
    available: number;
    onOrder: number;
    requested: number;
    reorderPoint: number;
    /** Kitna hona chahiye: reorder point × 2, ya (lead time + 30 din) ka forecast use, jo bara ho. */
    target: number;
    quantity: number;
    unitCost: number;
    amount: number;
    dailyUsage: number;
    daysOfCover: number | null;
    stockoutDate: string | null;
    runway: StockRow["runway"];
    /** Kyun list mein: reorder point se neeche, ya forecast ke mutabiq lead time se pehle khatam. */
    why: "below_reorder_point" | "forecast";
  }[];
  total: number;
};

/**
 * Mangwane ki tajweez. List mein do qism ke products: reorder point par ya neeche, ya forecast ke mutabiq jo vendor ke
 * lead time se pehle khatam honge (roz ka use × din). Miqdaar = target − available − on order − requested (kam az kam 1),
 * target = max(reorder point × 2, roz ka use × (lead time + 30 din)). Products preferred vendor ke hisaab se groups mein,
 * taake har group ek purchase request ban sake. Sirf tajweez: kuch nahi banta.
 */
export async function suggestReorders(ctx: Ctx) {
  const stock = await stockLevels(ctx);
  return forTenant(ctx, async (db) => {
    // Jo maal request ho chuka hai magar abhi PO nahi bana (pending, ya approved bina PO), woh bhi ginti mein:
    // warna har nayi plan wahi miqdaar dobara mangwane ko kehti (double order).
    const q = await db.query<{ sku: string; requested: number }>(
      `SELECT p.sku, sum(l.quantity)::int AS requested
         FROM request_lines l
         JOIN purchase_requests r ON r.org_id = l.org_id AND r.request_id = l.request_id
         JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
        WHERE l.org_id = $1 AND r.status IN ('pending', 'approved')
          AND NOT EXISTS (SELECT 1 FROM purchase_orders po WHERE po.org_id = l.org_id AND po.request_id = l.request_id)
        GROUP BY p.sku`,
      [ctx.orgId],
    );
    const requestedOf = new Map(q.rows.map((r) => [r.sku, r.requested]));
    const low = stock
      .map((r) => ({ ...r, requested: requestedOf.get(r.sku) ?? 0 }))
      .filter((r) => {
        if (r.available + r.onOrder + r.requested <= r.reorderPoint) return true;
        // Forecast: jo request ho chuka woh bhi aa raha hai; us ke saath bhi lead time se pehle khatam ho to list mein.
        return r.dailyUsage > 0 && (r.available + r.onOrder + r.requested) / r.dailyUsage < (r.leadTimeDays ?? 7);
      });
    const v = await db.query<{ sku: string; vendor: string | null; lead: number | null }>(
      `SELECT p.sku, v.name AS vendor, v.lead_time_days AS lead FROM products p
         LEFT JOIN vendors v ON v.org_id = p.org_id AND v.vendor_id = p.preferred_vendor_id WHERE p.org_id = $1`,
      [ctx.orgId],
    );
    const vendorOf = new Map(v.rows.map((r) => [r.sku, r]));
    const groups = new Map<string, ReorderGroup>();
    for (const r of low) {
      const pv = vendorOf.get(r.sku);
      const key = pv?.vendor ?? "";
      const target = Math.max(r.reorderPoint * 2, Math.ceil(r.dailyUsage * ((r.leadTimeDays ?? 7) + 30)));
      const quantity = Math.max(1, target - r.available - r.onOrder - r.requested);
      const why = r.available + r.onOrder + r.requested <= r.reorderPoint ? ("below_reorder_point" as const) : ("forecast" as const);
      const g = groups.get(key) ?? { vendor: pv?.vendor ?? null, leadTimeDays: pv?.lead ?? null, lines: [], total: 0 };
      g.lines.push({ sku: r.sku, name: r.name, available: r.available, onOrder: r.onOrder, requested: r.requested, reorderPoint: r.reorderPoint, target, quantity, dailyUsage: r.dailyUsage, daysOfCover: r.daysOfCover, stockoutDate: r.stockoutDate, runway: r.runway, why, unitCost: r.unitCost, amount: money(quantity * r.unitCost) });
      g.total = money(g.total + quantity * r.unitCost);
      groups.set(key, g);
    }
    // Har group mein jo sab se pehle khatam hoga woh upar (forecast na ho to aakhir mein).
    for (const g of groups.values()) g.lines.sort((x, y) => (x.daysOfCover ?? Infinity) - (y.daysOfCover ?? Infinity));
    // Pehle woh vendors jin ka lead time zyada (unhe pehle mangwana chahiye), phir bina vendor wale.
    const list = [...groups.values()].sort((a, b) => (a.vendor === null ? 1 : b.vendor === null ? -1 : (b.leadTimeDays ?? 0) - (a.leadTimeDays ?? 0)));
    return { groups: list, departments: await budgets(db, ctx.orgId), total: money(list.reduce((s, g) => s + g.total, 0)) };
  });
}

// ───────────── Purchase-order board ─────────────

export type BoardCard = { ref: string; requestNo: string; vendor: string; department: string; total: number; status: string; waitingFor: string | null; eta: string | null; daysLate: number; since: string };
type BoardRow = {
  request_no: string;
  po_no: string | null;
  vendor: string;
  department: string;
  total: string;
  req_status: string;
  waiting_for: string | null;
  ship_status: string | null;
  eta: string | null;
  days_late: number | null;
  since: Date;
};

/** Har request aur PO ek card, apne stage ke column mein: approval → ordered → on the way → delayed → delivered (30 din). */
export async function purchaseBoard(ctx: Ctx) {
  return forTenant(ctx, async (db) => {
    const r = await db.query<BoardRow>(
      `SELECT pr.request_no, po.po_no, v.name AS vendor, d.name AS department, pr.status AS req_status,
              (SELECT sum(l.quantity * l.unit_cost) FROM request_lines l WHERE l.org_id = pr.org_id AND l.request_id = pr.request_id) AS total,
              (SELECT a.approver_role FROM approvals a WHERE a.org_id = pr.org_id AND a.request_id = pr.request_id AND a.status = 'waiting') AS waiting_for,
              s.status AS ship_status, to_char(s.eta, 'YYYY-MM-DD') AS eta,
              CASE WHEN s.status <> 'delivered' THEN greatest(0, (now() AT TIME ZONE 'Asia/Karachi')::date - s.eta) END AS days_late,
              coalesce((SELECT max(u.at) FROM shipment_updates u WHERE u.org_id = s.org_id AND u.shipment_id = s.shipment_id), po.ordered_at, pr.created_at) AS since
         FROM purchase_requests pr
         JOIN vendors v ON v.org_id = pr.org_id AND v.vendor_id = pr.vendor_id
         JOIN departments d ON d.org_id = pr.org_id AND d.department_id = pr.department_id
         LEFT JOIN purchase_orders po ON po.org_id = pr.org_id AND po.request_id = pr.request_id
         LEFT JOIN shipments s ON s.org_id = po.org_id AND s.po_id = po.po_id
        WHERE pr.org_id = $1 AND (pr.status IN ('pending', 'approved') OR pr.decided_at > now() - interval '30 days')
        ORDER BY since DESC LIMIT 120`,
      [ctx.orgId],
    );
    const columns: Record<"approval" | "ordered" | "on_the_way" | "delayed" | "delivered" | "closed", BoardCard[]> = {
      approval: [],
      ordered: [],
      on_the_way: [],
      delayed: [],
      delivered: [],
      closed: [],
    };
    for (const x of r.rows) {
      const card: BoardCard = {
        ref: x.po_no ?? x.request_no,
        requestNo: x.request_no,
        vendor: x.vendor,
        department: x.department,
        total: money(x.total),
        status: x.ship_status ?? x.req_status,
        waitingFor: x.waiting_for,
        eta: x.eta,
        daysLate: x.days_late ?? 0,
        since: iso(x.since)!,
      };
      if (x.req_status === "pending") columns.approval.push(card);
      else if (x.req_status !== "approved") columns.closed.push(card); // rejected, expired, refused
      else if (x.ship_status === "delivered") columns.delivered.push(card);
      else if (x.ship_status === "delayed" || (x.days_late ?? 0) > 0) columns.delayed.push(card);
      else if (x.ship_status === "in_transit" || x.ship_status === "customs") columns.on_the_way.push(card);
      else columns.ordered.push(card);
    }
    const sum = (c: BoardCard[]) => money(c.reduce((s, x) => s + x.total, 0));
    return { columns, totals: { approval: sum(columns.approval), inFlight: sum([...columns.ordered, ...columns.on_the_way, ...columns.delayed]) } };
  });
}

// ───────────── Vendor scorecard ─────────────

export type VendorScore = {
  vendor: string;
  country: string;
  leadTimeDays: number;
  orders: number;
  spend: number;
  delivered: number;
  onTime: number;
  onTimePct: number | null;
  avgDaysLate: number | null;
  open: number;
  lateNow: number;
  rejected: number;
  notes: string | null;
  grade: "A" | "B" | "C" | "new";
};
type ScoreRow = {
  vendor: string;
  country: string;
  lead: number;
  notes: string | null;
  orders: number;
  spend: string | null;
  delivered: number;
  on_time: number;
  avg_late: string | null;
  open: number;
  late_now: number;
  rejected: number;
};

/**
 * Pichhle 180 din: har vendor ke POs, kharch, waqt par delivery (delivered ki tareekh ≤ ETA, Pakistan ka din), late
 * deliveries ki average deri, abhi khule aur abhi late POs. Grade: A ≥ 90% waqt par, B ≥ 70%, C us se kam, "new" jab
 * abhi koi delivery nahi.
 */
export async function vendorScorecard(ctx: Ctx): Promise<VendorScore[]> {
  return forTenant(ctx, async (db) => {
    const r = await db.query<ScoreRow>(
      `WITH po AS (
         SELECT pr.vendor_id, po.po_id, s.status, s.eta,
                (SELECT sum(l.quantity * l.unit_cost) FROM request_lines l WHERE l.org_id = pr.org_id AND l.request_id = pr.request_id) AS total,
                (SELECT (max(u.at) AT TIME ZONE 'Asia/Karachi')::date FROM shipment_updates u
                  WHERE u.org_id = s.org_id AND u.shipment_id = s.shipment_id AND u.status = 'delivered') AS delivered_on
           FROM purchase_orders po
           JOIN purchase_requests pr ON pr.org_id = po.org_id AND pr.request_id = po.request_id
           JOIN shipments s ON s.org_id = po.org_id AND s.po_id = po.po_id
          WHERE po.org_id = $1 AND po.ordered_at > now() - interval '180 days')
       SELECT v.name AS vendor, v.country, v.lead_time_days AS lead, v.notes,
              count(po.po_id)::int AS orders, sum(po.total) AS spend,
              count(*) FILTER (WHERE po.status = 'delivered')::int AS delivered,
              count(*) FILTER (WHERE po.status = 'delivered' AND po.delivered_on <= po.eta)::int AS on_time,
              avg(po.delivered_on - po.eta) FILTER (WHERE po.status = 'delivered' AND po.delivered_on > po.eta) AS avg_late,
              count(*) FILTER (WHERE po.status IS NOT NULL AND po.status <> 'delivered')::int AS open,
              count(*) FILTER (WHERE po.status <> 'delivered' AND po.eta < (now() AT TIME ZONE 'Asia/Karachi')::date)::int AS late_now,
              (SELECT count(*) FROM purchase_requests x
                WHERE x.org_id = v.org_id AND x.vendor_id = v.vendor_id AND x.status = 'rejected' AND x.created_at > now() - interval '180 days')::int AS rejected
         FROM vendors v LEFT JOIN po ON po.vendor_id = v.vendor_id
        WHERE v.org_id = $1
        GROUP BY v.org_id, v.vendor_id ORDER BY sum(po.total) DESC NULLS LAST, v.name`,
      [ctx.orgId],
    );
    return r.rows.map((x) => {
      const onTimePct = x.delivered ? Math.round((x.on_time / x.delivered) * 100) : null;
      return {
        vendor: x.vendor,
        country: x.country,
        leadTimeDays: x.lead,
        orders: x.orders,
        spend: money(x.spend),
        delivered: x.delivered,
        onTime: x.on_time,
        onTimePct,
        avgDaysLate: x.avg_late === null ? null : Math.round(Number(x.avg_late) * 10) / 10,
        open: x.open,
        lateNow: x.late_now,
        rejected: x.rejected,
        notes: x.notes,
        grade: onTimePct === null ? ("new" as const) : onTimePct >= 90 ? ("A" as const) : onTimePct >= 70 ? ("B" as const) : ("C" as const),
      };
    });
  });
}

// ───────────── Spend analytics ─────────────

export type SpendAnalytics = {
  months: number;
  from: string;
  to: string;
  total: number;
  /** Pichhle utne hi mahinon ke muqable mein % badlav; pehle ka data na ho to null. */
  previousTotal: number;
  deltaPct: number | null;
  byMonth: { month: string; label: string; spend: number; budget: number }[];
  byVendor: { vendor: string; spend: number; orders: number; share: number }[];
  byDepartment: { department: string; spend: number; budget: number; usedPct: number }[];
  topProducts: { sku: string; name: string; quantity: number; spend: number }[];
  /** Is mahine ki raftar se mahine ke aakhir tak kharch (budget ke muqable). */
  thisMonth: { spent: number; budget: number; projected: number; dayOfMonth: number; daysInMonth: number };
};

/**
 * Kharch kahan ja raha hai: purchase orders (cancelled ke ilawa) ki raqam, PO ke din (Pakistan ka mahina) ke hisaab se,
 * mahine-war budget ke saath, vendor aur department ke hisaab se, sab se zyada khareeday gaye products, aur is mahine ki
 * raftar se mahine ke aakhir ka andaza. Sab ek transaction mein, sirf caller ki company (RLS + org_id).
 */
export async function spendAnalytics(ctx: Ctx, months: number, now = Date.now()): Promise<SpendAnalytics> {
  return forTenant(ctx, async (db) => {
    // Period: is mahine samet pichhle `months` mahine (Pakistan ke mahine).
    const bounds = await db.query<{ from_m: string; to_m: string; prev_m: string }>(
      `SELECT to_char(date_trunc('month', now() AT TIME ZONE 'Asia/Karachi') - make_interval(months => $1 - 1), 'YYYY-MM-DD') AS from_m,
              to_char(date_trunc('month', now() AT TIME ZONE 'Asia/Karachi') + interval '1 month', 'YYYY-MM-DD') AS to_m,
              to_char(date_trunc('month', now() AT TIME ZONE 'Asia/Karachi') - make_interval(months => 2 * $1 - 1), 'YYYY-MM-DD') AS prev_m`,
      [months],
    );
    const { from_m: from, to_m: to, prev_m: prev } = bounds.rows[0];
    // Har PO line, Pakistan ke mahine ke saath. Ek CTE, chaar jor.
    const LINES = `WITH lines AS (
        SELECT to_char(po.ordered_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM') AS month, (po.ordered_at AT TIME ZONE 'Asia/Karachi')::date AS day,
               po.po_id, v.name AS vendor, d.name AS department, p.sku, p.name AS product, l.quantity, l.quantity * l.unit_cost AS amount
          FROM purchase_orders po
          JOIN purchase_requests pr ON pr.org_id = po.org_id AND pr.request_id = po.request_id
          JOIN request_lines l ON l.org_id = po.org_id AND l.request_id = po.request_id
          JOIN vendors v ON v.org_id = pr.org_id AND v.vendor_id = pr.vendor_id
          JOIN departments d ON d.org_id = pr.org_id AND d.department_id = pr.department_id
          JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
         WHERE po.org_id = $1 AND po.status <> 'cancelled'
           AND (po.ordered_at AT TIME ZONE 'Asia/Karachi')::date >= $2::date AND (po.ordered_at AT TIME ZONE 'Asia/Karachi')::date < $3::date)`;
    const byMonth = await db.query<{ month: string; spend: string }>(`${LINES} SELECT month, sum(amount) AS spend FROM lines GROUP BY month`, [ctx.orgId, from, to]);
    const byVendor = await db.query<{ vendor: string; spend: string; orders: number }>(
      `${LINES} SELECT vendor, sum(amount) AS spend, count(DISTINCT po_id)::int AS orders FROM lines GROUP BY vendor ORDER BY sum(amount) DESC LIMIT 8`,
      [ctx.orgId, from, to],
    );
    const byDept = await db.query<{ department: string; spend: string; budget: string }>(
      `${LINES} SELECT d.name AS department, coalesce((SELECT sum(amount) FROM lines WHERE lines.department = d.name), 0) AS spend, d.monthly_budget AS budget
         FROM departments d WHERE d.org_id = $1 ORDER BY 2 DESC`,
      [ctx.orgId, from, to],
    );
    const top = await db.query<{ sku: string; name: string; quantity: number; spend: string }>(
      `${LINES} SELECT sku, product AS name, sum(quantity)::int AS quantity, sum(amount) AS spend FROM lines GROUP BY sku, product ORDER BY sum(amount) DESC LIMIT 5`,
      [ctx.orgId, from, to],
    );
    const prevTotal = await db.query<{ spend: string }>(`${LINES} SELECT coalesce(sum(amount), 0) AS spend FROM lines`, [ctx.orgId, prev, from]);
    const monthlyBudget = money(byDept.rows.reduce((s, d) => s + Number(d.budget), 0));

    // Har mahina dikhao, khaali bhi (chart mein khaali mahina 0 ho, gayab nahi).
    const series: SpendAnalytics["byMonth"] = [];
    const start = new Date(`${from}T00:00:00Z`);
    for (let i = 0; i < months; i++) {
      const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
      const month = d.toISOString().slice(0, 7);
      const label = new Intl.DateTimeFormat("en-GB", { month: "short", year: "2-digit", timeZone: "UTC" }).format(d);
      series.push({ month, label, spend: money(byMonth.rows.find((r) => r.month === month)?.spend), budget: monthlyBudget });
    }
    const total = money(series.reduce((s, m) => s + m.spend, 0));
    const previousTotal = money(prevTotal.rows[0].spend);

    // Is mahine ki raftar: ab tak ka kharch ÷ guzre din × mahine ke din.
    const today = new Date(new Date(now).toLocaleString("en-US", { timeZone: "Asia/Karachi" }));
    const dayOfMonth = today.getDate();
    const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    const spentNow = series[series.length - 1]?.spend ?? 0;
    const totalVendors = byVendor.rows.reduce((s, v) => s + Number(v.spend), 0);

    return {
      months,
      from,
      to,
      total,
      previousTotal,
      deltaPct: previousTotal > 0 ? Math.round(((total - previousTotal) / previousTotal) * 100) : null,
      byMonth: series,
      byVendor: byVendor.rows.map((v) => ({ vendor: v.vendor, spend: money(v.spend), orders: v.orders, share: totalVendors ? Math.round((Number(v.spend) / totalVendors) * 100) : 0 })),
      byDepartment: byDept.rows.map((d) => {
        const budget = money(Number(d.budget) * months);
        return { department: d.department, spend: money(d.spend), budget, usedPct: budget ? Math.round((Number(d.spend) / budget) * 100) : 0 };
      }),
      topProducts: top.rows.map((t) => ({ sku: t.sku, name: t.name, quantity: t.quantity, spend: money(t.spend) })),
      thisMonth: { spent: spentNow, budget: monthlyBudget, projected: money((spentNow / Math.max(1, dayOfMonth)) * daysInMonth), dayOfMonth, daysInMonth },
    };
  });
}

// ───────────── Roz ka low-stock scan (service identity) ─────────────

export type LowStockItem = { sku: string; name: string; available: number; onOrder: number; reorderPoint: number; daysOfCover: number | null; stockoutDate: string | null; runway: StockRow["runway"] };

/** Ek company ke woh products jo reorder point par/neeche hain, ya forecast mein lead time se pehle khatam honge. */
export async function lowStockFor(tenant: Tenant, now = Date.now()): Promise<LowStockItem[]> {
  const rows = await stockLevels(tenant, {}, now);
  return rows
    .filter((r) => r.low || r.runway === "critical")
    .sort((a, b) => (a.daysOfCover ?? Infinity) - (b.daysOfCover ?? Infinity) || a.available - b.available)
    .map((r) => ({ sku: r.sku, name: r.name, available: r.available, onOrder: r.onOrder, reorderPoint: r.reorderPoint, daysOfCover: r.daysOfCover, stockoutDate: r.stockoutDate, runway: r.runway }));
}
