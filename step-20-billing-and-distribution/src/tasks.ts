// Step 14: MCP Tasks extension (io.modelcontextprotocol/tasks) for the sales report.
// Spec: https://modelcontextprotocol.io/extensions/tasks/overview (ext-tasks, 2026-07-28).
//
//   tools/call generate_sales_report   client ne extension declare kiya ho -> CreateTaskResult (resultType "task")
//                                      foran, Workflow instance ban chuka ho tab. Warna aam CallToolResult (fallback).
//   tasks/get    {taskId}              report row (sirf caller ki company, RLS) -> working | input_required |
//                                      completed (result = CallToolResult) | cancelled
//   tasks/update {taskId, inputResponses}  confirmation form ka jawab -> Workflow ko event (sirf usi user se)
//   tasks/cancel {taskId}              Workflow instance terminate, report "cancelled"
//
// Task ID = Workflow instance ID = report ID (crypto.randomUUID: andaza nahi lagaya ja sakta). Har request par
// company verified token se; doosri company ka task "nahi mila" (-32602) hai, uski maujoodgi bhi nahi batate.
//
// Kyun HTTP layer par: SDK (v2.4) tools/call ke result ko CallToolResult schema se jaanchta hai, aur
// resultType "task" wahan nahi guzarta. Is liye yeh chand methods /mcp handler se pehle yahin jawab dete hain;
// baaqi sab kuch (tools/list, server/discover waghera) SDK ke paas jata hai.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { span } from "./observe";
import {
  CONFIRM_EVENT,
  describeReport,
  markReport,
  MAX_RANGE_DAYS,
  rangeDays,
  recordReport,
  reportStatus,
  type ConfirmPayload,
  type ReportParams,
  type ReportStatus,
} from "./report-workflow";
import { envelopeOf, type TenantContext } from "./tenant";
import { RATE_LIMIT, userStateFor } from "./user-state";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const TASK_TOOL = "generate_sales_report";
export const CONFIRM_KEY = "confirm-size";
const TTL_MS = 7 * 24 * 60 * 60 * 1000; // report row hamesha rehti hai; task ka "handle" 7 din
const POLL_MS = 3000;

const MISSING_CAPABILITY = -32021;
const INVALID_PARAMS = -32602;
const INTERNAL = -32603;

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

/** Client ne ISI request ke _meta mein tasks extension declare kiya? (spec: per-request, pehle ka declare kaafi nahi) */
export function clientSupportsTasks(params: Record<string, unknown> | undefined): boolean {
  const meta = params?._meta as Record<string, unknown> | undefined;
  const caps = meta?.["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Record<string, unknown> } | undefined;
  return !!caps?.extensions && TASKS_EXTENSION in caps.extensions;
}

const ok = (id: Rpc["id"], result: Record<string, unknown>) => Response.json({ jsonrpc: "2.0", id: id ?? null, result });
const fail = (id: Rpc["id"], code: number, message: string, data?: unknown) =>
  Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
const missingCapability = (id: Rpc["id"]) =>
  fail(id, MISSING_CAPABILITY, "Missing required client capability", { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });

// ───────────── Arguments of generate_sales_report (tool aur task dono) ─────────────

export const GenerateArgs = z.object({
  from: z.iso.date().describe("First day of the report, YYYY-MM-DD."),
  to: z.iso.date().describe("Last day of the report, YYYY-MM-DD (not in the future). Ranges longer than a year ask the user to confirm."),
});

/** Range ki jaanch: model ke liye saaf wajah, ya null. */
export function checkRange(from: string, to: string, today: string): string | null {
  if (from > to) return `"from" (${from}) is after "to" (${to}). Swap them.`;
  if (to > today) return `"to" (${to}) is in the future (today is ${today}). Use today or earlier.`;
  if (from < "2000-01-01") return `"from" must be 2000-01-01 or later.`;
  if (rangeDays(from, to) > MAX_RANGE_DAYS) return `The range is longer than ${MAX_RANGE_DAYS} days. Split it into smaller reports.`;
  return null;
}

/** Report row + Workflow instance. Task ID tabhi lautta hai jab dono ban chuke hon (spec: durably created). */
export async function startReport(ctx: TenantContext, from: string, to: string): Promise<{ ok: true; reportId: string } | { ok: false; error: string }> {
  const reportId = crypto.randomUUID();
  try {
    await recordReport(ctx, reportId, from, to);
  } catch {
    return { ok: false, error: "The report could not be started. Nothing was changed; try again in a moment." };
  }
  try {
    const params: ReportParams = { envelope: envelopeOf(ctx), reportId, from, to };
    await span("workflow.create", { workflow: "sales-report", reportId }, () => env.SALES_REPORT.create({ id: reportId, params }));
  } catch (err) {
    console.error("report workflow create failed", { orgId: ctx.orgId, requestId: ctx.requestId, message: (err as Error).message });
    await markReport(ctx, reportId, "failed", "The job could not be started.", "stopped").catch(() => {});
    return { ok: false, error: "The report job could not be started. Try again in a moment." };
  }
  return { ok: true, reportId };
}

// ───────────── Report -> Task ─────────────

/** CallToolResult jo task "completed" hone par result mein jata hai (wahi jo get_report_status deta). */
export function reportToolResult(r: ReportStatus) {
  const isError = r.status === "refused" || r.status === "expired" || r.status === "failed";
  // createdById (user ka asal ID) model tak nahi jata.
  const { createdById: _hidden, ...structured } = r as ReportStatus & { createdById?: string };
  return { content: [{ type: "text", text: describeReport(r) }], structuredContent: { ...structured, workflowError: null }, isError };
}

/** Report ki halat -> spec ka DetailedTask. */
export function taskOf(r: ReportStatus): Record<string, unknown> {
  const base = { taskId: r.reportId, createdAt: r.createdAt, lastUpdatedAt: r.updatedAt, ttlMs: TTL_MS };
  switch (r.status) {
    case "running":
      return { ...base, status: "working", statusMessage: r.step, pollIntervalMs: POLL_MS };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for you to confirm the report size.",
        pollIntervalMs: POLL_MS,
        inputRequests: {
          [CONFIRM_KEY]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: r.confirmMessage ?? "This report covers more than a year of data. Build it anyway?",
              requestedSchema: {
                type: "object",
                properties: { confirm: { type: "boolean", title: "Build this large report", description: "Yes to continue, no to cancel." } },
                required: ["confirm"],
              },
            },
          },
        },
      };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: r.reason ?? "Cancelled." };
    default:
      // Report ban gayi (awaiting_approval/published) ya tool-level wajah se ruki (refused/expired/failed):
      // dono "completed", result mein CallToolResult (spec: isError wale tool results bhi completed).
      return {
        ...base,
        status: "completed",
        statusMessage: r.status === "awaiting_approval" ? "Report built. An admin can publish it with approve_report." : describeReport(r).split("\n")[0],
        result: reportToolResult(r),
      };
  }
}

// ───────────── HTTP-level handler ─────────────

async function rateLimited(ctx: TenantContext): Promise<string | null> {
  const r = await userStateFor(ctx).hitRateLimit({ orgId: ctx.orgId, userId: ctx.userId });
  return r.ok ? null : `Rate limit reached: at most ${RATE_LIMIT} write actions per user per minute. Nothing was changed. Wait ${r.retryAfterSeconds} second(s), then try again.`;
}

/** Caller ki company mein task (report) dhundo. Nahi mila = -32602, chahe kisi aur company ka ho ya maujood hi na ho. */
async function findTask(ctx: TenantContext, taskId: unknown) {
  if (typeof taskId !== "string" || !z.uuid().safeParse(taskId).success) return null;
  return reportStatus(ctx, taskId);
}

/**
 * /mcp par aane wali JSON-RPC request: agar yeh Tasks ka kaam hai to jawab (Response), warna null (SDK sambhale).
 * `today` Pakistan ki tareekh (index.ts deta hai).
 */
export async function handleTaskRequest(body: unknown, ctx: TenantContext, today: string): Promise<Response | null> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const rpc = body as Rpc;
  const { id, method, params } = rpc;
  if (typeof method !== "string") return null;

  if (method === "tools/call") {
    // Sirf generate_sales_report, aur sirf jab client ne isi request par extension declare kiya. Warna SDK ka aam tool.
    if (params?.name !== TASK_TOOL || !clientSupportsTasks(params)) return null;
    const args = GenerateArgs.safeParse(params.arguments ?? {});
    if (!args.success) return fail(id, INVALID_PARAMS, `Invalid arguments for tool ${TASK_TOOL}: ${args.error.message}`);
    // Tool-level ghaltiyan aam CallToolResult (isError) hoti hain, task nahi.
    const toolError = (text: string) => ok(id, { resultType: "complete", content: [{ type: "text", text }], isError: true });
    const limited = await rateLimited(ctx);
    if (limited) return toolError(limited);
    const bad = checkRange(args.data.from, args.data.to, today);
    if (bad) return toolError(`${bad} Nothing was started.`);
    const started = await startReport(ctx, args.data.from, args.data.to);
    if (!started.ok) return toolError(started.error);
    const r = await reportStatus(ctx, started.reportId);
    if (!r) return fail(id, INTERNAL, "The task was created but could not be read back. Try tasks/get shortly.");
    return ok(id, { resultType: "task", ...taskOf(r), status: "working", statusMessage: "The report job has started." });
  }

  if (method !== "tasks/get" && method !== "tasks/update" && method !== "tasks/cancel") return null;
  if (!clientSupportsTasks(params)) return missingCapability(id);

  try {
    const r = await findTask(ctx, params?.taskId);
    if (!r) return fail(id, INVALID_PARAMS, "Failed to retrieve task: Task not found");

    if (method === "tasks/get") return ok(id, { resultType: "complete", ...taskOf(r) });

    if (method === "tasks/cancel") {
      // Cooperative cancel: Workflow instance terminate karo (jo step chal raha ho wahin ruk jata hai), report "cancelled".
      if (r.status === "running" || r.status === "awaiting_confirmation") {
        try {
          await (await env.SALES_REPORT.get(r.reportId)).terminate();
        } catch (err) {
          // Instance pehle hi khatam ho chuka ho to terminate fail hota hai; report phir bhi cancelled.
          console.warn("tasks/cancel: terminate failed", { orgId: ctx.orgId, taskId: r.reportId, message: (err as Error).message });
        }
        await markReport(ctx, r.reportId, "cancelled", "Cancelled by the user.", "stopped");
      }
      return ok(id, { resultType: "complete" });
    }

    // tasks/update: confirmation ka jawab, sirf usi user se jis ne task shuru kiya (usi company mein, upar check ho chuka).
    if (r.createdById !== ctx.userId) return fail(id, INVALID_PARAMS, "Only the user who started this task can answer it.");
    const responses = (params?.inputResponses ?? {}) as Record<string, unknown>;
    // Spec: jo key abhi outstanding nahi (pehle se jawab, ya kabhi maangi hi nahi), use chup chaap chhod do.
    if (r.status !== "awaiting_confirmation" || !(CONFIRM_KEY in responses)) return ok(id, { resultType: "complete" });
    const answer = responses[CONFIRM_KEY] as { action?: string; content?: { confirm?: unknown } } | undefined;
    const accept = answer?.action === "accept" && answer.content?.confirm === true;
    const payload: ConfirmPayload = { accept, orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
    await (await env.SALES_REPORT.get(r.reportId)).sendEvent({ type: CONFIRM_EVENT, payload });
    return ok(id, { resultType: "complete" });
  } catch (err) {
    console.error("task request failed", { method, orgId: ctx.orgId, requestId: ctx.requestId, message: (err as Error).message });
    return fail(id, INTERNAL, "The task could not be read or changed. Try again in a moment.");
  }
}
