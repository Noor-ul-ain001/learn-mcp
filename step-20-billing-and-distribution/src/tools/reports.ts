import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APPROVAL_EVENT, reportStatusSchema, type Approval, type ReportParams, type ReportStatus } from "../reports/contracts";
import { createReport, readReport, setStage } from "../reports/store";
import { tenantEnvelope, tenantFrom } from "../tenant";
import { adminOnly, logToolFailure, toolError } from "../tool-errors";
import { inSpan } from "../observability/trace";

// Three tools drive the generate_sales_report Workflow (src/reports/workflow.ts).
// The run's id is the report's id, and every report is a row of the caller's
// company in Neon, so a run of another company is simply "not found": a tool
// never touches a run before finding its report under row-level security.

const FINAL = new Set(["published", "refused", "expired", "failed", "cancelled"]);
const money = (n: number) => n.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function registerReportTools(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building the year-end sales report for one year in the background: totals by month and the top products and customers. It takes a little while, then " +
        "waits for an admin of the company to approve it (approve_report) before it is published. Returns a report_id at once; check progress with get_report_status. " +
        "Only call it when the user asks for a year-end or annual report.",
      inputSchema: z.object({ year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, for example 2026. Not in the future.") }),
      outputSchema: z.object({ report_id: z.string(), year: z.number().int(), stage: z.literal("queued") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }, ctx) => {
      const thisYear = new Date().getUTCFullYear();
      if (year > thisYear) return toolError(`${year} is in the future. Choose ${thisYear} or an earlier year.`);
      const caller = tenantFrom(ctx);
      const reportId = crypto.randomUUID();
      try {
        await createReport(caller, reportId, year);
        const params: ReportParams = { tenant: tenantEnvelope(caller), reportId, year, toYear: year };
        await inSpan("workflow.create sales-report", { "stockroom.org": params.tenant.orgId, "workflow.instance": reportId }, () => env.SALES_REPORT.create({ id: reportId, params }));
      } catch (error) {
        logToolFailure("start_sales_report", error, ctx);
        await setStage(caller, reportId, "failed", { reason: "The report could not be started." }).catch(() => {});
        return toolError("The report could not be started just now. Try start_sales_report again in a moment.");
      }
      return {
        content: [{ type: "text", text: `Started the ${year} sales report (report_id ${reportId}). It runs in the background; check it with get_report_status in a few seconds.` }],
        structuredContent: { report_id: reportId, year, stage: "queued" as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show where a year-end sales report is: queued, reading, computing, waiting_for_approval (an admin must call approve_report), published, refused, expired or failed, " +
        "with the reason if it stopped and, once computed, the report itself. Leave out report_id for the company's most recent report. Shows only the signed-in user's company's reports.",
      inputSchema: z.object({ report_id: z.uuid().optional().describe("The report_id start_sales_report returned.") }),
      outputSchema: reportStatusSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ report_id }, ctx) => {
      const caller = tenantFrom(ctx);
      try {
        const row = await readReport(caller, report_id ?? null);
        if (!row) return toolError(report_id ? `No report ${report_id} was found in your company. Check the id, or leave it out for the latest report.` : "Your company has no sales reports yet. Start one with start_sales_report.");
        let runStatus: string | null = null;
        try {
          runStatus = (await (await env.SALES_REPORT.get(row.report_id)).status()).status;
        } catch {
          runStatus = null; // The run's record can expire; the report row is what counts.
        }
        const status: ReportStatus = {
          report_id: row.report_id,
          year: row.year,
          to_year: row.to_year,
          stage: row.stage,
          progress: row.progress,
          finished: FINAL.has(row.stage),
          run_status: runStatus,
          reason: row.reason,
          started_by_you: row.started_by === caller.userId,
          approved_by_you: row.approved_by === caller.userId,
          started_at: row.started_at,
          published_at: row.published_at,
          summary: row.summary,
        };
        const s = row.summary;
        const next: Record<string, string> = {
          queued: "It is about to start; check again in a few seconds.",
          needs_confirmation: `It is waiting for the user who started it to confirm its size: ${row.progress ?? ""}`,
          cancelled: `It was cancelled: ${row.reason}`,
          reading: "It is reading the year's orders; check again in a few seconds.",
          computing: "It is computing the totals; check again in a few seconds.",
          waiting_for_approval: "It is ready and waiting for an admin of the company to approve it with approve_report.",
          published: `Published${row.published_at ? ` at ${row.published_at}` : ""}.`,
          refused: `It was stopped: ${row.reason}`,
          expired: `It expired: ${row.reason}`,
          failed: `It failed: ${row.reason}`,
        };
        const headline = s
          ? ` ${s.to_year > s.year ? `${s.year}-${s.to_year}` : s.year}: revenue ${money(s.revenue)} from ${s.orders} orders. Best month ${[...s.by_month].sort((a, b) => b.revenue - a.revenue)[0]?.month}; top product ${s.top_products[0]?.name ?? "none"}; top customer ${s.top_customers[0]?.name ?? "none"}.`
          : "";
        const years = row.to_year > row.year ? `${row.year}-${row.to_year}` : `${row.year}`;
        return { content: [{ type: "text", text: `Report ${row.report_id} (${years}): ${row.stage}. ${next[row.stage]}${headline}` }], structuredContent: status };
      } catch (error) {
        logToolFailure("get_report_status", error, ctx);
        return toolError("The report's status could not be read just now. Try get_report_status again in a moment.");
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a year-end sales report that is waiting_for_approval, so it is published. Admins of the company only. Only call it when the user, an admin, explicitly asks to approve " +
        "that report after seeing it. Approving an already published report changes nothing.",
      inputSchema: z.object({ report_id: z.uuid().describe("The report to approve, from get_report_status.") }),
      outputSchema: z.object({ report_id: z.string(), approval_sent: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }, ctx) => {
      const caller = tenantFrom(ctx);
      if (caller.role !== "admin") return adminOnly("approve a sales report");
      try {
        // Found under row-level security first: another company's run is "not found".
        const row = await readReport(caller, report_id);
        if (!row) return toolError(`No report ${report_id} was found in your company. Check the id with get_report_status.`);
        if (row.stage === "published") {
          return { content: [{ type: "text", text: `Report ${report_id} is already published; nothing changed.` }], structuredContent: { report_id, approval_sent: false } };
        }
        if (row.stage !== "waiting_for_approval") {
          return toolError(`Report ${report_id} can't be approved now: it is ${row.stage}. ${FINAL.has(row.stage) ? "Start a new report." : "Wait until get_report_status says waiting_for_approval."}`);
        }
        const approval: Approval = { approverId: caller.userId, requestId: caller.requestId };
        await (await env.SALES_REPORT.get(report_id)).sendEvent({ type: APPROVAL_EVENT, payload: approval });
        return {
          content: [{ type: "text", text: `Approval sent for report ${report_id}. It publishes in a moment, after your admin rights are checked again; confirm with get_report_status.` }],
          structuredContent: { report_id, approval_sent: true },
        };
      } catch (error) {
        logToolFailure("approve_report", error, ctx);
        return toolError("The approval could not be sent just now. Nothing changed. Try approve_report again in a moment.");
      }
    },
  );
}
