import { env } from "cloudflare:workers";
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CONFIRM_EVENT, type Confirmation, type ReportStage } from "../reports/contracts";
import { readReport, setStage, type ReportRow } from "../reports/store";
import { tenantFrom, type WithAuth } from "../tenant";

// The MCP Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28), for the
// generate_sales_report Workflow (step 14). Written by hand: the SDK has no
// helper for it yet. The pieces:
//
// - generate_sales_report (src/tools/report-task.ts) answers a client that
//   declares the extension with a task handle (resultType "task") whose
//   taskId is the report id, which is also the Workflow instance id.
// - tasks/get reads the report row (under row-level security, and only one
//   the caller started) and maps its stage to a task status; the finished
//   report is the task's result.
// - tasks/update carries the answer to input_required (the size check for a
//   report of more than one year) to the waiting Workflow as an event.
// - tasks/cancel terminates the Workflow run.
//
// A task belongs to the company AND user who started it. Any other caller,
// including a colleague, gets the same "Task not found" as for a made-up id,
// so a task id can't be used to learn that another company's task exists.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const CONFIRM_KEY = "confirm-size";
/** Tasks (their report rows) are kept; this tells clients how long to keep polling. */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const POLL_INTERVAL_MS = 3000;

const MISSING_CAPABILITY = -32021;
const INVALID_PARAMS = -32602;

type Ctx = WithAuth & { mcpReq?: { _meta?: Record<string, unknown>; envelope?: unknown; inputResponses?: Record<string, unknown> } };

/** Did the client declare the Tasks extension on THIS request (per-request, as the extension requires)? */
export function clientSupportsTasks(ctx: Ctx): boolean {
  // The SDK lifts the request's _meta envelope into ctx.mcpReq.envelope, under its full key.
  const envelope = ctx.mcpReq?.envelope as Record<string, unknown> | undefined;
  const caps = (envelope?.["io.modelcontextprotocol/clientCapabilities"] ?? ctx.mcpReq?._meta?.["io.modelcontextprotocol/clientCapabilities"]) as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return !!caps?.extensions && TASKS_EXTENSION in caps.extensions;
}

function requireTasks(ctx: Ctx): void {
  if (!clientSupportsTasks(ctx)) {
    throw new ProtocolError(MISSING_CAPABILITY, "Missing required client capability", { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
  }
}

/** The caller's own report for this task id, or a "Task not found" error. */
async function ownTask(ctx: Ctx, taskId: string): Promise<ReportRow> {
  const row = z.uuid().safeParse(taskId).success ? await readReport(tenantFrom(ctx), taskId, true) : null;
  if (!row) throw new ProtocolError(INVALID_PARAMS, "Failed to retrieve task: Task not found");
  return row;
}

const WORKING: ReportStage[] = ["queued", "reading", "computing"];

/** The report's text and structured result, as the tool would have returned it. */
export function reportResult(row: ReportRow) {
  const s = row.summary;
  const years = row.to_year > row.year ? `${row.year}-${row.to_year}` : `${row.year}`;
  const text = s
    ? `Sales report ${years}: revenue ${s.revenue.toFixed(2)} from ${s.orders} orders. Top product ${s.top_products[0]?.name ?? "none"}; top customer ${s.top_customers[0]?.name ?? "none"}. ` +
      (row.stage === "published" ? "Published." : "Saved; an admin of the company must approve it with approve_report before it is published.")
    : `Sales report ${years}: ${row.stage}.`;
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: { report_id: row.report_id, year: row.year, to_year: row.to_year, stage: row.stage, summary: s },
  };
}

/** The report row as a task (the DetailedTask that tasks/get returns). */
export function taskFor(row: ReportRow) {
  const base = {
    taskId: row.report_id,
    createdAt: row.started_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  if (WORKING.includes(row.stage)) return { ...base, status: "working" as const, statusMessage: row.progress ?? `The report is ${row.stage}.` };
  if (row.stage === "needs_confirmation") {
    return {
      ...base,
      status: "input_required" as const,
      statusMessage: row.progress ?? "The report needs your confirmation.",
      inputRequests: {
        [CONFIRM_KEY]: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: row.progress ?? "This report covers more than one year. Build it?",
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean", title: "Build the report", description: "Yes builds it; no cancels it." } },
              required: ["confirm"],
            },
          },
        },
      },
    };
  }
  if (row.stage === "cancelled") return { ...base, status: "cancelled" as const, statusMessage: row.reason ?? "Cancelled." };
  if (row.stage === "waiting_for_approval" || row.stage === "published") return { ...base, status: "completed" as const, statusMessage: "The report is ready.", result: reportResult(row) };
  // refused, expired, failed: the job ended without a report. That is a tool
  // result with isError, so the task is "completed", not "failed" (which the
  // extension keeps for JSON-RPC errors).
  return {
    ...base,
    status: "completed" as const,
    statusMessage: row.reason ?? `The report ${row.stage}.`,
    result: { content: [{ type: "text" as const, text: row.reason ?? `The report ${row.stage}.` }], isError: true },
  };
}

const taskIdParams = z.object({ taskId: z.string().min(1).max(128) }).loose();
// The SDK lifts inputResponses out of params into ctx.mcpReq.inputResponses
// (its multi-round-trip handling), so it is optional here and read from both.
const updateParams = taskIdParams.extend({ inputResponses: z.record(z.string(), z.unknown()).optional() });
const elicitAnswer = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.record(z.string(), z.unknown()).optional() }).loose();

export function registerReportTasks(mcp: McpServer): void {
  const server = mcp.server;
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.setRequestHandler("tasks/get", { params: taskIdParams }, async (params, ctx) => {
    requireTasks(ctx as Ctx);
    const row = await ownTask(ctx as Ctx, params.taskId);
    return { resultType: "complete", ...taskFor(row) };
  });

  server.setRequestHandler("tasks/update", { params: updateParams }, async (params, ctx) => {
    requireTasks(ctx as Ctx);
    // Only the user who started the task, in its company, reaches this point
    // (ownTask), and the /mcp guard has just re-checked that they are still a
    // member. The Workflow checks the answer's user against its envelope again.
    const row = await ownTask(ctx as Ctx, params.taskId);
    const responses = params.inputResponses ?? (ctx as Ctx).mcpReq?.inputResponses ?? {};
    const answer = elicitAnswer.safeParse(responses[CONFIRM_KEY]);
    // Unknown keys, already-answered requests and malformed answers are ignored, as the extension says.
    if (row.stage === "needs_confirmation" && answer.success) {
      const payload: Confirmation = { userId: tenantFrom(ctx as Ctx).userId, confirm: answer.data.action === "accept" && answer.data.content?.confirm === true };
      await (await env.SALES_REPORT.get(row.report_id)).sendEvent({ type: CONFIRM_EVENT, payload });
    }
    return { resultType: "complete" };
  });

  server.setRequestHandler("tasks/cancel", { params: taskIdParams }, async (params, ctx) => {
    requireTasks(ctx as Ctx);
    const row = await ownTask(ctx as Ctx, params.taskId);
    // Only a task that is still running can be cancelled; a finished one stays as it is.
    if (WORKING.includes(row.stage) || row.stage === "needs_confirmation") {
      try {
        await (await env.SALES_REPORT.get(row.report_id)).terminate();
      } catch {
        // Already ended: the row below still records the cancellation.
      }
      await setStage(tenantFrom(ctx as Ctx), row.report_id, "cancelled", { reason: "Cancelled at the user's request." });
    }
    return { resultType: "complete" };
  });
}
