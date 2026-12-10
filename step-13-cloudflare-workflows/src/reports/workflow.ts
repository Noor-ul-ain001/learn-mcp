import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { companyPlacement, currentMembership, type TenantContext, type TenantEnvelope } from "../tenant";
import { APPROVAL_EVENT, approvalSchema, reportParamsSchema, type Approval, type ReportParams, type ReportStage } from "./contracts";
import { readPage, setStage, summarize, type PageTotals } from "./store";

// The generate_sales_report Workflow (step 13): a durable job in named steps.
//
// Each step.do() result is saved by Workflows. If the Worker crashes or is
// redeployed mid-run, the run resumes from the last finished step, and the
// steps already done are NOT run again: their saved results are replayed. A
// step that throws is retried (RETRY below). So every step must be safe to
// run twice: here each one only reads, or sets the report's row to a fixed
// value (src/reports/store.ts).
//
// The run carries the tenant envelope (company, user, request), never a role.
// Rights are read again from the sign-in database at the start, and right
// before publishing, because days can pass while it waits for approval.

const RETRY: WorkflowStepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };
/** 500 pages of 100 orders: far more than a year of a small distributor's orders. */
const MAX_PAGES = 500;
export const APPROVAL_TIMEOUT = "7 days";

/** The company's database for this run; the role is not needed to read or to record the report. */
const runAs = (tenant: TenantEnvelope, placement: Pick<TenantContext, "tier" | "database">): TenantContext => ({ ...tenant, role: "member", ...placement });

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ reportId: string; stage: ReportStage }> {
    const { tenant, reportId, year } = reportParamsSchema.parse(event.payload);
    let caller: TenantContext | null = null;
    try {
      // 1. Is the person who started it still in the company? Also finds
      //    where the company's data lives (shared or its own database).
      const start = await step.do("check the starter", RETRY, async () => {
        const member = await currentMembership(this.env.AUTH_DB, tenant.userId, tenant.orgId);
        const placement = member ?? (await companyPlacement(this.env.AUTH_DB, tenant.orgId));
        if (!placement) return { ok: false, tier: "shared" as const, database: null, gone: true };
        const as = runAs(tenant, placement);
        if (member) await setStage(as, reportId, "reading");
        else await setStage(as, reportId, "refused", { reason: "Stopped: the person who started this report is no longer a member of the company." });
        return { ok: !!member, tier: placement.tier, database: placement.database, gone: false };
      });
      if (!start.ok) return { reportId, stage: "refused" };
      caller = runAs(tenant, start);
      const as = caller;

      // 2. Read the year's orders a page at a time. Each page is its own
      //    step, so a crash on page 7 resumes at page 7, and each saved
      //    result is a page's partial totals (a few KB), not its rows.
      const pages: PageTotals[] = [];
      let after = 0;
      for (let n = 1; n <= MAX_PAGES; n++) {
        const page = await step.do(`read orders page ${n}`, RETRY, () => readPage(as, year, after));
        pages.push(page);
        after = page.lastOrderId;
        if (page.done) break;
      }

      // 3. Compute the report from the pages (pure), and 4. save it.
      const summary = await step.do("compute the totals", RETRY, async () => {
        await setStage(as, reportId, "computing");
        return summarize(year, pages);
      });
      await step.do("save the report", RETRY, async () => {
        await setStage(as, reportId, "waiting_for_approval", { summary });
      });

      // 5. Wait for an admin's approval (approve_report sends the event).
      //    While it waits the run uses no CPU and costs nothing; Workflows
      //    keeps its state and wakes it when the event arrives or the
      //    timeout passes.
      let payload: unknown;
      try {
        payload = (await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
      } catch {
        await step.do("mark expired", RETRY, async () => {
          await setStage(as, reportId, "expired", { reason: `No admin approved the report within ${APPROVAL_TIMEOUT}. Start a new report if it is still needed.` });
        });
        return { reportId, stage: "expired" };
      }
      // Checked, not trusted: the payload is whatever the event carried.
      const approval = approvalSchema.parse(payload);

      // 6. Publish, after checking both people's CURRENT rights again.
      const stage = await step.do("publish", RETRY, async (): Promise<ReportStage> => {
        const approver = await currentMembership(this.env.AUTH_DB, approval.approverId, tenant.orgId);
        const starter = await currentMembership(this.env.AUTH_DB, tenant.userId, tenant.orgId);
        let reason: string | null = null;
        if (approver?.role !== "admin") reason = "Not published: the person who approved it is no longer an admin of the company. An admin can start and approve a new report.";
        else if (!starter) reason = "Not published: the person who started this report is no longer a member of the company.";
        if (reason) {
          await setStage(as, reportId, "refused", { reason });
          return "refused";
        }
        await setStage(as, reportId, "published", { approvedBy: approval.approverId });
        return "published";
      });
      return { reportId, stage };
    } catch (error) {
      // A step failed every retry (or the params were bad): record it for
      // get_report_status, then let the run end as errored.
      if (caller) {
        const as = caller;
        await step.do("mark failed", RETRY, async () => {
          await setStage(as, reportId, "failed", { reason: "A step of the report failed after several tries (the database may have been unavailable). Start the report again." });
        });
      }
      throw error;
    }
  }
}
