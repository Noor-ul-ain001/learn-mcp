import { env } from "cloudflare:workers";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ReportParams } from "../reports/contracts";
import { createReport, readReport, setStage } from "../reports/store";
import { clientSupportsTasks, taskFor } from "../tasks/report-tasks";
import { tenantEnvelope, tenantFrom } from "../tenant";
import { logToolFailure, toolError } from "../tool-errors";
import { WIDGET_URIS } from "../widgets/contracts";
import { inSpan } from "../observability/trace";

// generate_sales_report (step 14): the step 13 Workflow as an MCP task.
// A client that declares the Tasks extension on this call gets a task handle
// at once and follows the run with tasks/get. Any other client gets an
// ordinary result with the report id, and follows it with get_report_status
// (the step 13 tools stay as the fallback). The TaskStatus widget shows
// progress, then the report, in either case.

export function registerReportTask(server: McpServer): void {
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report (task)",
      description:
        "Build a sales report for one year, or several years (year to to_year), as a background task: totals by month and the top products and customers. " +
        "A report of more than one year first asks the user to confirm its size. The finished report is saved, and an admin must approve it (approve_report) before it is published. " +
        "Shows a live progress card. Only call it when the user asks for a sales report for a year or years.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).describe("The first year to report on, for example 2025."),
        to_year: z.number().int().min(2000).max(2100).optional().describe("The last year, for a report over several years (at most 10). Leave out for one year."),
      }),
      outputSchema: z.object({ report_id: z.string(), year: z.number().int(), to_year: z.number().int() }),
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year, to_year }, ctx) => {
      const toYear = to_year ?? year;
      const thisYear = new Date().getUTCFullYear();
      if (toYear > thisYear) return toolError(`${toYear} is in the future. Choose ${thisYear} or an earlier year.`);
      if (toYear < year || toYear > year + 9) return toolError("to_year must be the same as year or later, and cover at most 10 years.");
      const tasks = clientSupportsTasks(ctx);
      // Without Tasks there is no way to ask "build a report this big?", so
      // keep to one year there.
      if (!tasks && toYear > year) {
        return toolError("This app can't show the confirmation a report of several years needs. Report one year at a time (call this tool once per year).");
      }

      const caller = tenantFrom(ctx);
      const reportId = crypto.randomUUID();
      try {
        await createReport(caller, reportId, year, toYear);
        const params: ReportParams = { tenant: tenantEnvelope(caller), reportId, year, toYear };
        await inSpan("workflow.create sales-report", { "stockroom.org": params.tenant.orgId, "workflow.instance": reportId }, () => env.SALES_REPORT.create({ id: reportId, params }));
      } catch (error) {
        logToolFailure("generate_sales_report", error, ctx);
        await setStage(caller, reportId, "failed", { reason: "The report could not be started." }).catch(() => {});
        return toolError("The report could not be started just now. Try again in a moment.");
      }
      const years = toYear > year ? `${year}-${toYear}` : `${year}`;
      const content = [{ type: "text" as const, text: `Started the ${years} sales report as a background task (report_id ${reportId}).` }];
      const structuredContent = { report_id: reportId, year, to_year: toYear };

      if (!tasks) {
        return { content: [{ type: "text", text: `${content[0]!.text} Check it with get_report_status.` }], structuredContent };
      }
      // The task handle. The row exists, so tasks/get resolves at once, as the
      // extension requires. content stays as a text fallback.
      const row = await readReport(caller, reportId, true);
      return { resultType: "task", ...taskFor(row!), content, structuredContent };
    },
  );
}
