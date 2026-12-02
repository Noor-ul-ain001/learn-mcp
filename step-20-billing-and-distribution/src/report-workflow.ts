// Steps 13-14: generate_sales_report, ek Cloudflare Workflow (durable execution).
// Har step.do ka natija Cloudflare save karta hai. Worker beech mein ruk jaye (crash, deploy, timeout) to run
// wahin se chalta hai: jo steps ho chuke, woh dobara nahi chalte, unka saved natija milta hai. Fail hone wala
// step khud retry hota hai. Isi liye har step "idempotent" hona chahiye: do dafa chale to bhi natija wahi.
//
// Step 14: yahi Workflow ab MCP task bhi hai (src/tasks.ts). Task ID = Workflow instance ID = report ID.
//   1. check starter          user abhi bhi company ka member hai? (warna refused)
//   2. size check             range ek saal se lambi? To orders gino, task "input_required" (confirmation form),
//                             aur step.waitForEvent se user ke jawab (tasks/update) ka intezar. Na = cancelled.
//   3. read orders page N     range ke orders 500 500 karke (keyset pagination), har page ke totals. Sirf parhna.
//   4. compute totals         pages ko jodna: mahine, top products, top customers. Sirf hisaab, database nahi.
//   5. save report            report Neon mein, status awaiting_approval. Task yahan "completed" ho jata hai.
//   6. wait for approval      step.waitForEvent: admin ka approve_report. Run "so" jata hai, koi CPU nahi.
//   7. publish                approver abhi bhi admin aur starter abhi bhi member? Phir published (sirf ek dafa).
// tasks/cancel instance ko terminate karta hai: jo step chal raha ho wahin ruk jata hai, aage kuch nahi hota.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type Tenant } from "./db";
import { recheckEnvelope, tenantOfOrg, TenantEnvelope, type TenantContext } from "./tenant";
import { backgroundStopReason } from "./billing";

export const PAGE_SIZE = 500;
export const MAX_PAGES = 200; // 100,000 orders: is se bari range ek report mein nahi
export const APPROVAL_EVENT = "approval";
export const APPROVAL_TIMEOUT = "7 days";
export const CONFIRM_EVENT = "confirm-size";
export const CONFIRM_TIMEOUT = "1 day";
/** Is se lambi range par user se confirmation (ek saal, leap year samet). */
export const MAX_DAYS_WITHOUT_CONFIRM = 366;
export const MAX_RANGE_DAYS = 3660; // ~10 saal
const TOP = 5;

const IsoDate = z.iso.date();
export const ReportParams = z.object({
  envelope: TenantEnvelope,
  reportId: z.uuid(),
  from: IsoDate,
  to: IsoDate,
});
export type ReportParams = z.infer<typeof ReportParams>;

export const ApprovalPayload = z.object({ approverId: z.string().min(1).max(100), requestId: z.string().min(1).max(100) });
export type ApprovalPayload = z.infer<typeof ApprovalPayload>;

/** tasks/update se aaya jawab. Kis ne diya (company + user) bhi saath, taake Workflow khud parkh sake. */
export const ConfirmPayload = z.object({
  accept: z.boolean(),
  orgId: z.string().min(1).max(100),
  userId: z.string().min(1).max(100),
  requestId: z.string().min(1).max(100),
});
export type ConfirmPayload = z.infer<typeof ConfirmPayload>;

/** Dono tareekhon ke beech din (shamil): 2026-01-01..2026-12-31 = 365. */
export function rangeDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

type Totals = { revenue: number; orders: number };
type Page = {
  cursor: number;
  more: boolean;
  orders: number;
  months: Record<string, Totals>;
  products: Record<string, { revenue: number; quantity: number }>;
  customers: Record<string, Totals>;
};

export type ReportSummary = {
  year: number;
  from: string;
  to: string;
  orders: number;
  revenue: number;
  months: { month: string; revenue: number; orders: number }[];
  topProducts: { product: string; revenue: number; quantity: number }[];
  topCustomers: { customer: string; revenue: number; orders: number }[];
};

const round = (n: number) => Math.round(n * 100) / 100;

/** Range mein kitne orders: confirmation form mein user ko size batane ke liye. Sirf SELECT. */
export async function countOrders(tenant: Tenant, from: string, to: string): Promise<number> {
  return forTenant(tenant, async (db) => {
    const r = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN $2 AND $3`, [tenant.orgId, from, to]);
    return r.rows[0].n;
  });
}

/** Ek page: order_id ke hisaab se agle PAGE_SIZE orders, aur un ki lines ke totals. Sirf SELECT, is liye retry mehfooz. */
export async function readPage(tenant: Tenant, from: string, to: string, after: number): Promise<Page> {
  return forTenant(tenant, async (db) => {
    const res = await db.query<{ order_id: number; month: string; customer: string; product: string; quantity: number; amount: number }>(
      `WITH page AS (
         SELECT order_id, order_date, customer_id FROM orders
          WHERE org_id = $1 AND order_date BETWEEN $2 AND $3 AND order_id > $4
          ORDER BY order_id LIMIT ${PAGE_SIZE}
       )
       SELECT page.order_id, to_char(page.order_date, 'YYYY-MM') AS month, c.name AS customer, p.name AS product,
              oi.quantity, (oi.quantity * oi.unit_price)::float8 AS amount
         FROM page
         JOIN customers c   ON c.org_id = $1 AND c.customer_id = page.customer_id
         JOIN order_items oi ON oi.org_id = $1 AND oi.order_id = page.order_id
         JOIN products p    ON p.org_id = $1 AND p.product_id = oi.product_id`,
      [tenant.orgId, from, to, after],
    );
    const page: Page = { cursor: after, more: false, orders: 0, months: {}, products: {}, customers: {} };
    const seen = new Set<number>();
    const customerOrders = new Map<string, Set<number>>();
    for (const r of res.rows) {
      page.cursor = Math.max(page.cursor, r.order_id);
      const firstLine = !seen.has(r.order_id);
      seen.add(r.order_id);
      const m = (page.months[r.month] ??= { revenue: 0, orders: 0 });
      m.revenue += r.amount;
      if (firstLine) m.orders++;
      const p = (page.products[r.product] ??= { revenue: 0, quantity: 0 });
      p.revenue += r.amount;
      p.quantity += r.quantity;
      const c = (page.customers[r.customer] ??= { revenue: 0, orders: 0 });
      c.revenue += r.amount;
      if (!customerOrders.has(r.customer)) customerOrders.set(r.customer, new Set());
      customerOrders.get(r.customer)!.add(r.order_id);
    }
    for (const [name, ids] of customerOrders) page.customers[name].orders = ids.size;
    page.orders = seen.size;
    page.more = seen.size === PAGE_SIZE;
    return page;
  });
}

/** Pages ko jodna. Sirf hisaab (database nahi), is liye jitni dafa chale, natija wahi. */
export function combine(range: { from: string; to: string }, pages: Page[]): ReportSummary {
  const months: Record<string, Totals> = {};
  const products: Record<string, { revenue: number; quantity: number }> = {};
  const customers: Record<string, Totals> = {};
  let orders = 0;
  for (const pg of pages) {
    orders += pg.orders;
    for (const [k, v] of Object.entries(pg.months)) {
      const t = (months[k] ??= { revenue: 0, orders: 0 });
      t.revenue += v.revenue;
      t.orders += v.orders;
    }
    for (const [k, v] of Object.entries(pg.products)) {
      const t = (products[k] ??= { revenue: 0, quantity: 0 });
      t.revenue += v.revenue;
      t.quantity += v.quantity;
    }
    for (const [k, v] of Object.entries(pg.customers)) {
      const t = (customers[k] ??= { revenue: 0, orders: 0 });
      t.revenue += v.revenue;
      t.orders += v.orders; // ek order ek hi page mein hota hai, is liye seedha jod
    }
  }
  const byRevenue = <T extends { revenue: number }>(a: T, b: T) => b.revenue - a.revenue;
  return {
    year: Number(range.from.slice(0, 4)),
    from: range.from,
    to: range.to,
    orders,
    revenue: round(Object.values(months).reduce((s, m) => s + m.revenue, 0)),
    months: Object.entries(months)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, t]) => ({ month, revenue: round(t.revenue), orders: t.orders })),
    topProducts: Object.entries(products)
      .map(([product, t]) => ({ product, revenue: round(t.revenue), quantity: t.quantity }))
      .sort(byRevenue)
      .slice(0, TOP),
    topCustomers: Object.entries(customers)
      .map(([customer, t]) => ({ customer, revenue: round(t.revenue), orders: t.orders }))
      .sort(byRevenue)
      .slice(0, TOP),
  };
}

type ReportFields = {
  status?: string;
  step?: string;
  summary?: ReportSummary;
  reason?: string;
  approvedBy?: string;
  published?: boolean;
  confirmMessage?: string;
};

/**
 * Report row ka status/step badalna. Ek hi value dobara likhna kuch nahi badalta: retry mehfooz.
 * "cancelled" ke baad koi step status wapas nahi badal sakta (tasks/cancel aakhri faisla hai).
 */
async function setReport(tenant: Tenant, reportId: string, f: ReportFields) {
  await forTenant(tenant, (db) =>
    db.query(
      `UPDATE sales_reports
          SET status = COALESCE($3, status), step = COALESCE($4, step), summary = COALESCE($5::jsonb, summary),
              reason = COALESCE($6, reason), approved_by = COALESCE($7, approved_by),
              published_at = CASE WHEN $8 THEN COALESCE(published_at, now()) ELSE published_at END,
              confirm_message = COALESCE($9, confirm_message), updated_at = now()
        WHERE org_id = $1 AND report_id = $2 AND status <> 'cancelled'`,
      [
        tenant.orgId,
        reportId,
        f.status ?? null,
        f.step ?? null,
        f.summary ? JSON.stringify(f.summary) : null,
        f.reason?.slice(0, 500) ?? null,
        f.approvedBy ?? null,
        f.published ?? false,
        f.confirmMessage?.slice(0, 500) ?? null,
      ],
    ),
  );
}

/** Retries: Neon tak pohanchne ki chhoti ghaltiyan 3 dafa, barhte waqfe ke saath. */
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<{ status: string; reason?: string }> {
    const { envelope, reportId, from, to } = ReportParams.parse(event.payload);
    // Company ka database (tier). User ka haq is se nahi milta; woh har zaroori kaam se pehle dobara dekha jata hai.
    const tenant = await step.do("find company database", DB_STEP, () => tenantOfOrg(this.env.AUTH_DB, envelope.orgId));

    /** Run khatam, wajah ke saath, aur kuch nahi likha. */
    const stop = async (status: "refused" | "cancelled" | "expired", reason: string) => {
      await step.do(`mark ${status}`, DB_STEP, () => setReport(tenant, reportId, { status, step: "stopped", reason }));
      return { status, reason };
    };

    try {
      const starter = await step.do("check starter", DB_STEP, async () => (await recheckEnvelope(this.env.AUTH_DB, envelope)) !== null);
      if (!starter) return await stop("refused", "Stopped: the user who started this report is no longer a member of the company.");
      // Step 20: company ka plan abhi bhi reports deta hai? (Neon se, source of truth)
      const planAtStart = await step.do("check plan", DB_STEP, () => backgroundStopReason(envelope.orgId));
      if (planAtStart) return await stop("refused", planAtStart);

      // Step 14: ek saal se lambi range = bara kaam. User ko size bata kar poochho (task input_required).
      const days = rangeDays(from, to);
      if (days > MAX_DAYS_WITHOUT_CONFIRM) {
        const orders = await step.do("count orders", DB_STEP, () => countOrders(tenant, from, to));
        await step.do("ask to confirm size", DB_STEP, () =>
          setReport(tenant, reportId, {
            status: "awaiting_confirmation",
            step: "waiting for the user to confirm the report size",
            confirmMessage: `This report covers ${days} days (${from} to ${to}) and ${orders} orders, more than a year of data. Build it anyway?`,
          }),
        );
        let answer: ConfirmPayload;
        try {
          const ev = await step.waitForEvent<ConfirmPayload>("wait for size confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
          answer = ConfirmPayload.parse(ev.payload);
        } catch {
          return await stop("cancelled", `Cancelled: nobody confirmed the report size within ${CONFIRM_TIMEOUT}.`);
        }
        // Jawab usi company aur usi user ka hona chahiye jis ne task shuru kiya (tool bhi yahi check karta hai).
        if (answer.orgId !== envelope.orgId || answer.userId !== envelope.userId) {
          return await stop("cancelled", "Cancelled: the confirmation did not come from the user who started this report.");
        }
        // Aur woh user ABHI bhi company ka member ho (intezar ke dauran hataya ja sakta tha).
        const stillMember = await step.do("re-check starter after confirmation", DB_STEP, async () => (await recheckEnvelope(this.env.AUTH_DB, envelope)) !== null);
        if (!stillMember) return await stop("cancelled", "Cancelled: the user who started this report was removed from the company while it waited for confirmation.");
        if (!answer.accept) return await stop("cancelled", "Cancelled: the user chose not to build this large report.");
        await step.do("confirmed", DB_STEP, () => setReport(tenant, reportId, { status: "running", step: "confirmed; reading orders" }));
      }

      const pages: Page[] = [];
      let cursor = 0;
      for (let n = 1; n <= MAX_PAGES; n++) {
        const page = await step.do(`read orders page ${n}`, DB_STEP, async () => {
          await setReport(tenant, reportId, { step: `reading orders (page ${n})` });
          return readPage(tenant, from, to, cursor);
        });
        pages.push(page);
        cursor = page.cursor;
        if (!page.more) break;
      }

      const summary = await step.do("compute totals", async () => combine({ from, to }, pages));

      // Likhne se pehle dobara: starter abhi bhi member? (pages parhne mein waqt lag sakta hai)
      const stillMember = await step.do("re-check starter", DB_STEP, async () => (await recheckEnvelope(this.env.AUTH_DB, envelope)) !== null);
      if (!stillMember) return await stop("refused", "Stopped before saving: the user who started this report is no longer a member of the company.");
      const planBeforeSave = await step.do("re-check plan", DB_STEP, () => backgroundStopReason(envelope.orgId));
      if (planBeforeSave) return await stop("refused", planBeforeSave);
      await step.do("save report", DB_STEP, () => setReport(tenant, reportId, { status: "awaiting_approval", step: "waiting for an admin to approve", summary }));

      // Intezar: instance "so" jata hai (koi CPU ya paisa nahi). approve_report event bhejta hai; 7 din mein na aaye to expired.
      let approval: ApprovalPayload;
      try {
        const ev = await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        approval = ApprovalPayload.parse(ev.payload);
      } catch {
        return await stop("expired", `No admin approved the report within ${APPROVAL_TIMEOUT}. Start a new report.`);
      }

      // Authority at run time: publish se theek pehle, database se. Approve karte waqt ka role kaafi nahi.
      const rights = await step.do("re-check approver and starter", DB_STEP, async () => {
        const approver = await recheckEnvelope(this.env.AUTH_DB, { orgId: envelope.orgId, userId: approval.approverId, requestId: approval.requestId });
        const starterNow = await recheckEnvelope(this.env.AUTH_DB, envelope);
        return { approverAdmin: approver?.role === "admin", starterMember: starterNow !== null };
      });
      if (!rights.approverAdmin) return await stop("refused", "Refused at publish time: the approver is no longer an admin of the company.");
      if (!rights.starterMember) return await stop("refused", "Refused at publish time: the user who started this report is no longer a member of the company.");

      await step.do("publish", DB_STEP, () => setReport(tenant, reportId, { status: "published", step: "done", approvedBy: approval.approverId, published: true }));
      return { status: "published" };
    } catch (err) {
      // Koi step saari retries ke baad bhi fail: report par wajah likho, phir run "errored" ho jaye.
      await step.do("mark failed", DB_STEP, () =>
        setReport(tenant, reportId, { status: "failed", step: "stopped", reason: "A step kept failing after several retries. Start the report again." }),
      );
      throw err;
    }
  }
}

// ───────────── Tools aur tasks ke liye ─────────────

export const REPORT_STATUSES = ["running", "awaiting_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const;

export type ReportStatus = {
  reportId: string;
  year: number;
  from: string;
  to: string;
  status: (typeof REPORT_STATUSES)[number];
  step: string;
  reason: string | null;
  confirmMessage: string | null;
  startedBy: "you" | "someone else in your company";
  approvedBy: "you" | "someone else in your company" | null;
  summary: ReportSummary | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
};

/** Sirf caller ki company ki report (RLS + WHERE). Bina ID: company ki aakhri report. */
export async function reportStatus(ctx: TenantContext, reportId: string | undefined): Promise<(ReportStatus & { createdById: string }) | null> {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{
      report_id: string;
      year: number;
      from_date: string;
      to_date: string;
      status: ReportStatus["status"];
      step: string;
      reason: string | null;
      confirm_message: string | null;
      created_by: string;
      approved_by: string | null;
      summary: ReportSummary | null;
      created_at: Date;
      updated_at: Date;
      published_at: Date | null;
    }>(
      // Step 13 ki rows mein range nahi: saal se (1 Jan - 31 Dec).
      `SELECT report_id, year, to_char(COALESCE(from_date, make_date(year, 1, 1)), 'YYYY-MM-DD') AS from_date,
              to_char(COALESCE(to_date, make_date(year, 12, 31)), 'YYYY-MM-DD') AS to_date,
              status, step, reason, confirm_message, created_by, approved_by, summary, created_at, updated_at, published_at
         FROM sales_reports
        WHERE org_id = $1 AND ($2::uuid IS NULL OR report_id = $2::uuid) ORDER BY created_at DESC LIMIT 1`,
      [ctx.orgId, reportId ?? null],
    );
    if (r.rows.length === 0) return null;
    const x = r.rows[0];
    // User IDs model ko nahi dikhate: sirf "aap" ya "company ka koi aur".
    const who = (id: string) => (id === ctx.userId ? "you" : "someone else in your company") as ReportStatus["startedBy"];
    return {
      reportId: x.report_id,
      year: x.year,
      from: x.from_date,
      to: x.to_date,
      status: x.status,
      step: x.step,
      reason: x.reason,
      confirmMessage: x.status === "awaiting_confirmation" ? x.confirm_message : null,
      startedBy: who(x.created_by),
      approvedBy: x.approved_by ? who(x.approved_by) : null,
      summary: x.summary,
      createdAt: x.created_at.toISOString(),
      updatedAt: x.updated_at.toISOString(),
      publishedAt: x.published_at?.toISOString() ?? null,
      createdById: x.created_by,
    };
  });
}

export async function recordReport(ctx: TenantContext, reportId: string, from: string, to: string) {
  await forTenant(ctx, (db) =>
    db.query(`INSERT INTO sales_reports (org_id, report_id, created_by, year, from_date, to_date) VALUES ($1, $2, $3, $4, $5, $6)`, [
      ctx.orgId,
      reportId,
      ctx.userId,
      Number(from.slice(0, 4)),
      from,
      to,
    ]),
  );
}

/** Status badalna tools/tasks ki taraf se (cancel, start fail). Cancelled ke baad kuch nahi badalta. */
export async function markReport(ctx: TenantContext, reportId: string, status: "cancelled" | "failed" | "running", reason: string | null, step: string) {
  await forTenant(ctx, (db) =>
    db.query(
      `UPDATE sales_reports SET status = $3, reason = COALESCE($4, reason), step = $5, updated_at = now()
        WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('cancelled', 'published', 'refused', 'expired', 'failed')`,
      [ctx.orgId, reportId, status, reason, step],
    ),
  );
}

/** Model aur bina-widget clients ke liye report ka chhota text. get_report_status aur task result dono yahi dete hain. */
export function describeReport(r: ReportStatus, workflowError: string | null = null): string {
  const range = `${r.from} to ${r.to}`;
  const head = {
    running: `⏳ Report ${r.reportId} (${range}) is running: ${r.step}. Check again in a few seconds.`,
    awaiting_confirmation: `❓ Report ${r.reportId} (${range}) needs confirmation: ${r.confirmMessage ?? "it covers more than a year."}`,
    awaiting_approval: `📝 Report ${r.reportId} (${range}) is built and waiting for an admin to approve it with approve_report.`,
    published: `✅ Report ${r.reportId} (${range}) is published.`,
    refused: `⛔ Report ${r.reportId} (${range}) was stopped: ${r.reason}`,
    expired: `⌛ Report ${r.reportId} (${range}) expired: ${r.reason}`,
    failed: `❌ Report ${r.reportId} (${range}) failed: ${r.reason}`,
    cancelled: `🚫 Report ${r.reportId} (${range}) was cancelled: ${r.reason ?? "cancelled by the user."}`,
  }[r.status];
  const lines = [head];
  if (workflowError) lines.push(`Job error: ${workflowError}`);
  if (r.summary) {
    const s = r.summary;
    lines.push(
      `Totals (PKR): ${s.orders} orders, revenue ${s.revenue}.`,
      `By month: ${s.months.map((m) => `${m.month} ${m.revenue} (${m.orders})`).join("; ") || "no orders"}.`,
      `Top products: ${s.topProducts.map((p) => `${p.product} ${p.revenue}`).join("; ") || "none"}.`,
      `Top customers: ${s.topCustomers.map((c) => `${c.customer} ${c.revenue}`).join("; ") || "none"}.`,
    );
  }
  return lines.join("\n");
}
