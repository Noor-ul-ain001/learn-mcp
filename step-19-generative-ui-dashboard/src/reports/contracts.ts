import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant";

// Shapes shared by the report tools and the Workflow. The params and the
// approval event cross a boundary (stored by Workflows, sent by a tool), so
// both are checked with Zod when they arrive, like a queue message.

export const REPORT_STAGES = ["queued", "needs_confirmation", "reading", "computing", "waiting_for_approval", "published", "refused", "expired", "failed", "cancelled"] as const;
export type ReportStage = (typeof REPORT_STAGES)[number];

/** The Workflow's params: the tenant envelope (no role), the report and the year. */
export const reportParamsSchema = z.object({
  tenant: tenantEnvelopeSchema,
  reportId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
  /** The last year covered (step 14); the same as year for a one-year report. */
  toYear: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** The event approve_report sends, and that the "wait for approval" step waits for. */
export const APPROVAL_EVENT = "approve";
export const approvalSchema = z.object({ approverId: z.string().min(1).max(128), requestId: z.string().min(1).max(128) });
export type Approval = z.infer<typeof approvalSchema>;

/** The answer to "this report is big, build it?" (step 14), sent by tasks/update. */
export const CONFIRM_EVENT = "confirm";
export const confirmationSchema = z.object({ userId: z.string().min(1).max(128), confirm: z.boolean() });
export type Confirmation = z.infer<typeof confirmationSchema>;

const ranked = z.array(z.object({ name: z.string(), revenue: z.number(), quantity: z.number().int() }));
export const reportSummarySchema = z.object({
  year: z.number().int(),
  to_year: z.number().int(),
  orders: z.number().int(),
  lines: z.number().int(),
  revenue: z.number(),
  by_month: z.array(z.object({ month: z.string().describe("YYYY-MM"), revenue: z.number(), orders: z.number().int() })),
  top_products: ranked.describe("The 10 products with the most revenue."),
  top_customers: ranked.describe("The 10 customers with the most revenue."),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

export const reportStatusSchema = z.object({
  report_id: z.string(),
  year: z.number().int(),
  to_year: z.number().int(),
  stage: z
    .enum(REPORT_STAGES)
    .describe("queued → (needs_confirmation for more than one year) → reading → computing → waiting_for_approval → published; or refused, expired, failed, cancelled."),
  progress: z.string().nullable().describe("A short progress line, for example how many orders have been read."),
  finished: z.boolean(),
  run_status: z.string().nullable().describe("The Workflow run's own status (running, waiting, complete, errored…), if it could be read."),
  reason: z.string().nullable(),
  started_by_you: z.boolean(),
  approved_by_you: z.boolean(),
  started_at: z.string(),
  published_at: z.string().nullable(),
  summary: reportSummarySchema.nullable().describe("The report, once it has been computed."),
});
export type ReportStatus = z.infer<typeof reportStatusSchema>;
