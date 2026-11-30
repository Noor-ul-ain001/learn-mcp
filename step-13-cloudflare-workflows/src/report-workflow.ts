// Step 13: generate_sales_report, ek Cloudflare Workflow (durable execution).
// Har step.do ka natija Cloudflare save karta hai. Worker beech mein ruk jaye (crash, deploy, timeout) to run
// wahin se chalta hai: jo steps ho chuke, woh dobara nahi chalte, unka saved natija milta hai. Fail hone wala
// step khud retry hota hai. Isi liye har step "idempotent" hona chahiye: do dafa chale to bhi natija wahi.
//
//   1. check starter        user abhi bhi company ka member hai? (warna refused)
//   2. read orders page N    saal ke orders 500 500 karke (keyset pagination), har page ke totals. Sirf parhna.
//   3. compute totals        pages ko jodna: mahine, top products, top customers. Sirf hisaab, database nahi.
//   4. save report           report Neon mein, status awaiting_approval. Wahi values dobara likhna = wahi natija.
//   5. wait for approval     step.waitForEvent: admin ka approve_report. Run "so" jata hai, koi CPU nahi.
//   6. publish               approver abhi bhi admin aur starter abhi bhi member? Phir published (sirf ek dafa).
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type Tenant } from "./db";
import { recheckEnvelope, tenantOfOrg, TenantEnvelope, type TenantContext } from "./tenant";

export const PAGE_SIZE = 500;
export const MAX_PAGES = 200; // 100,000 orders: is se bara saal ek report mein nahi
export const APPROVAL_EVENT = "approval";
export const APPROVAL_TIMEOUT = "7 days";
const TOP = 5;

export const ReportParams = z.object({
  envelope: TenantEnvelope,
  reportId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof ReportParams>;

export const ApprovalPayload = z.object({ approverId: z.string().min(1).max(100), requestId: z.string().min(1).max(100) });
export type ApprovalPayload = z.infer<typeof ApprovalPayload>;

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
  orders: number;
  revenue: number;
  months: { month: string; revenue: number; orders: number }[];
  topProducts: { product: string; revenue: number; quantity: number }[];
  topCustomers: { customer: string; revenue: number; orders: number }[];
};

const round = (n: number) => Math.round(n * 100) / 100;

/** Ek page: order_id ke hisaab se agle PAGE_SIZE orders, aur un ki lines ke totals. Sirf SELECT, is liye retry mehfooz. */
export async function readPage(tenant: Tenant, year: number, after: number): Promise<Page> {
  return forTenant(tenant, async (db) => {
    const res = await db.query<{ order_id: number; month: string; customer: string; product: string; quantity: number; amount: number }>(
      `WITH page AS (
         SELECT order_id, order_date, customer_id FROM orders
          WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date < make_date($2 + 1, 1, 1) AND order_id > $3
          ORDER BY order_id LIMIT ${PAGE_SIZE}
       )
       SELECT page.order_id, to_char(page.order_date, 'YYYY-MM') AS month, c.name AS customer, p.name AS product,
              oi.quantity, (oi.quantity * oi.unit_price)::float8 AS amount
         FROM page
         JOIN customers c   ON c.org_id = $1 AND c.customer_id = page.customer_id
         JOIN order_items oi ON oi.org_id = $1 AND oi.order_id = page.order_id
         JOIN products p    ON p.org_id = $1 AND p.product_id = oi.product_id`,
      [tenant.orgId, year, after],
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
export function combine(year: number, pages: Page[]): ReportSummary {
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
    year,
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

/** Report row ka status/step badalna. Ek hi value dobara likhna kuch nahi badalta: retry mehfooz. */
async function setReport(tenant: Tenant, reportId: string, fields: { status?: string; step?: string; summary?: ReportSummary; reason?: string; approvedBy?: string; published?: boolean }) {
  await forTenant(tenant, (db) =>
    db.query(
      `UPDATE sales_reports
          SET status = COALESCE($3, status), step = COALESCE($4, step), summary = COALESCE($5::jsonb, summary),
              reason = COALESCE($6, reason), approved_by = COALESCE($7, approved_by),
              published_at = CASE WHEN $8 THEN COALESCE(published_at, now()) ELSE published_at END, updated_at = now()
        WHERE org_id = $1 AND report_id = $2`,
      [
        tenant.orgId,
        reportId,
        fields.status ?? null,
        fields.step ?? null,
        fields.summary ? JSON.stringify(fields.summary) : null,
        fields.reason?.slice(0, 500) ?? null,
        fields.approvedBy ?? null,
        fields.published ?? false,
      ],
    ),
  );
}

/** Retries: Neon tak pohanchne ki chhoti ghaltiyan 3 dafa, barhte waqfe ke saath. */
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<{ status: string; reason?: string }> {
    const { envelope, reportId, year } = ReportParams.parse(event.payload);
    // Company ka database (tier). User ka haq is se nahi milta; woh har zaroori kaam se pehle dobara dekha jata hai.
    const tenant = await step.do("find company database", DB_STEP, () => tenantOfOrg(this.env.AUTH_DB, envelope.orgId));

    /** User hata diya gaya ya haq chala gaya: run khatam, wajah ke saath, aur kuch nahi likha. */
    const refuse = async (reason: string) => {
      await step.do("mark refused", DB_STEP, () => setReport(tenant, reportId, { status: "refused", step: "stopped", reason }));
      return { status: "refused", reason };
    };

    try {
      const starter = await step.do("check starter", DB_STEP, async () => (await recheckEnvelope(this.env.AUTH_DB, envelope)) !== null);
      if (!starter) return await refuse("Stopped: the user who started this report is no longer a member of the company.");

      const pages: Page[] = [];
      let cursor = 0;
      for (let n = 1; n <= MAX_PAGES; n++) {
        const page = await step.do(`read orders page ${n}`, DB_STEP, async () => {
          await setReport(tenant, reportId, { step: `reading orders (page ${n})` });
          return readPage(tenant, year, cursor);
        });
        pages.push(page);
        cursor = page.cursor;
        if (!page.more) break;
      }

      const summary = await step.do("compute totals", async () => combine(year, pages));

      // Likhne se pehle dobara: starter abhi bhi member? (pages parhne mein waqt lag sakta hai)
      const stillMember = await step.do("re-check starter", DB_STEP, async () => (await recheckEnvelope(this.env.AUTH_DB, envelope)) !== null);
      if (!stillMember) return await refuse("Stopped before saving: the user who started this report is no longer a member of the company.");
      await step.do("save report", DB_STEP, () => setReport(tenant, reportId, { status: "awaiting_approval", step: "waiting for an admin to approve", summary }));

      // Intezar: instance "so" jata hai (koi CPU ya paisa nahi). approve_report event bhejta hai; 7 din mein na aaye to expired.
      let approval: ApprovalPayload;
      try {
        const ev = await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        approval = ApprovalPayload.parse(ev.payload);
      } catch {
        await step.do("mark expired", DB_STEP, () =>
          setReport(tenant, reportId, { status: "expired", step: "stopped", reason: `No admin approved the report within ${APPROVAL_TIMEOUT}. Start a new report.` }),
        );
        return { status: "expired" };
      }

      // Authority at run time: publish se theek pehle, database se. Approve karte waqt ka role kaafi nahi.
      const rights = await step.do("re-check approver and starter", DB_STEP, async () => {
        const approver = await recheckEnvelope(this.env.AUTH_DB, { orgId: envelope.orgId, userId: approval.approverId, requestId: approval.requestId });
        const starterNow = await recheckEnvelope(this.env.AUTH_DB, envelope);
        return { approverAdmin: approver?.role === "admin", starterMember: starterNow !== null };
      });
      if (!rights.approverAdmin) return await refuse("Refused at publish time: the approver is no longer an admin of the company.");
      if (!rights.starterMember) return await refuse("Refused at publish time: the user who started this report is no longer a member of the company.");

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

// ───────────── Tools ke liye ─────────────

export type ReportStatus = {
  reportId: string;
  year: number;
  status: "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";
  step: string;
  reason: string | null;
  startedBy: "you" | "someone else in your company";
  approvedBy: "you" | "someone else in your company" | null;
  summary: ReportSummary | null;
  createdAt: string;
  publishedAt: string | null;
};

/** Sirf caller ki company ki report (RLS + WHERE). Bina ID: company ki aakhri report. */
export async function reportStatus(ctx: TenantContext, reportId: string | undefined): Promise<ReportStatus | null> {
  return forTenant(ctx, async (db) => {
    const r = await db.query<{
      report_id: string;
      year: number;
      status: ReportStatus["status"];
      step: string;
      reason: string | null;
      created_by: string;
      approved_by: string | null;
      summary: ReportSummary | null;
      created_at: Date;
      published_at: Date | null;
    }>(
      `SELECT report_id, year, status, step, reason, created_by, approved_by, summary, created_at, published_at FROM sales_reports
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
      status: x.status,
      step: x.step,
      reason: x.reason,
      startedBy: who(x.created_by),
      approvedBy: x.approved_by ? who(x.approved_by) : null,
      summary: x.summary,
      createdAt: x.created_at.toISOString(),
      publishedAt: x.published_at?.toISOString() ?? null,
    };
  });
}

export async function recordReport(ctx: TenantContext, reportId: string, year: number) {
  await forTenant(ctx, (db) =>
    db.query(`INSERT INTO sales_reports (org_id, report_id, created_by, year) VALUES ($1, $2, $3, $4)`, [ctx.orgId, reportId, ctx.userId, year]),
  );
}
