import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant";

// The shapes shared by bulk_import_orders (the producer), the queue
// consumers and get_import_status. One Zod schema each: the TypeScript type
// and the runtime check, so a message from an older version of the Worker
// (or a hand-made one) is checked before it is trusted.

/** The columns every import file must have, in any order. One row is one order with one product line. */
export const IMPORT_COLUMNS = ["order_date", "customer", "product", "quantity"] as const;
export const MAX_IMPORT_ROWS = 2000;
export const MAX_IMPORT_CHARS = 200_000;
/** Rows per queue message: small enough for one short transaction each. */
export const ROWS_PER_MESSAGE = 50;

/** One CSV row as it travels on the queue: raw text, checked by the consumer. */
export const rawRowSchema = z.object({
  line: z.number().int().min(2),
  order_date: z.string().max(200),
  customer: z.string().max(400),
  product: z.string().max(400),
  quantity: z.string().max(50),
});
export type RawRow = z.infer<typeof rawRowSchema>;

/** One queue message: the tenant envelope, which import, and up to ROWS_PER_MESSAGE rows. */
export const importMessageSchema = z.object({
  kind: z.literal("order-import-batch"),
  tenant: tenantEnvelopeSchema,
  importId: z.uuid(),
  batch: z.number().int().min(1),
  rows: z.array(rawRowSchema).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

/** A row the consumer may turn into an order. */
export const importRowSchema = z.object({
  order_date: z.iso.date({ error: "the order_date is not a date in YYYY-MM-DD form" }),
  customer: z.string().trim().min(1, "the customer is empty").max(200, "the customer name is longer than 200 characters"),
  product: z.string().trim().min(1, "the product is empty").max(200, "the product name is longer than 200 characters"),
  quantity: z.coerce
    .number({ error: "the quantity is not a number" })
    .int("the quantity is not a whole number")
    .min(1, "the quantity must be at least 1")
    .max(10_000, "the quantity must be at most 10,000"),
});

export const importStatusSchema = z.object({
  import_id: z.string(),
  label: z.string().nullable(),
  status: z.enum(["queued", "done", "refused"]).describe("queued: still running; done: every row handled; refused: stopped, see refused_reason."),
  finished: z.boolean(),
  total_rows: z.number().int(),
  rows_done: z.number().int().describe("Rows that became orders."),
  rows_failed: z.number().int(),
  rows_waiting: z.number().int(),
  failures: z.array(z.object({ line: z.number().int(), reason: z.string() })).describe("The first failed rows, by CSV line number (the header is line 1)."),
  more_failures: z.number().int().describe("Failed rows not listed in failures."),
  refused_reason: z.string().nullable(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
});
export type ImportStatus = z.infer<typeof importStatusSchema>;
