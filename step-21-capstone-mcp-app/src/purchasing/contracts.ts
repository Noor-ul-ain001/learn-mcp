import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant";

// What the purchase-order approval Workflow is started with, and the events
// it waits for. Checked with Zod when they arrive, never trusted: an event's
// payload is whatever was sent.

export const poParamsSchema = z.object({
  tenant: tenantEnvelopeSchema,
  poId: z.number().int().positive(),
  poNumber: z.string().regex(/^PO-\d{4,8}$/),
  /** Days between delivery reminders, from the company's settings when the order was raised. */
  reminderDays: z.number().int().min(1).max(14),
});
export type PoParams = z.infer<typeof poParamsSchema>;

/** A manager's decision (decide_purchase_order), or a cancellation waking the run. */
export const DECISION_EVENT = "po-decision";
export const decisionSchema = z.object({
  decision: z.enum(["approve", "reject", "cancelled"]),
  by: z.string().min(1).max(128),
  reason: z.string().max(300).nullable(),
});
export type Decision = z.infer<typeof decisionSchema>;

/** The delivery was recorded (receive_delivery) or the order cancelled: stop reminding. */
export const DELIVERY_EVENT = "po-delivery";

/** How long an order waits for a manager's decision before it expires. */
export const APPROVAL_TIMEOUT = "7 days";
/** At most this many decisions are read (an invalid one is ignored and the run waits again). */
export const MAX_DECISIONS = 5;
/** Delivery reminders before the run stops reminding (the order stays sent and can still be received). */
export const MAX_REMINDERS = 5;
