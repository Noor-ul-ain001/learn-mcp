// Step 12: bulk order import with Cloudflare Queues.
//   bulk_import_orders (tool, producer): CSV check karo, imports table mein record, rows 50 50 ke batches mein
//     queue par, har message ke saath tenant envelope. Import ID foran wapas: lamba kaam tool call ke andar nahi.
//   consumer (isi Worker ka queue() handler): har batch ke liye envelope dobara check (user abhi bhi member/admin?),
//     phir har row ek order. Queue "at least once" hai, is liye har row ka natija (import_id, row_no) par likha jata hai,
//     aur dobara aaya hua message koi order dobara nahi banata.
//   get_import_status: rows done, failed (wajah ke saath) aur mukammal hua ya nahi.
import type { Client } from "pg";
import { z } from "zod";
import { forTenant, logDbError, type Tenant } from "./db";
import { createOrder, OrderInputError } from "./orders";
import { recheckEnvelope, tenantOfOrg, TenantEnvelope } from "./tenant";
import { backgroundStopReason } from "./billing";

export const CSV_HEADER = ["customer", "order_date", "product", "quantity"] as const;
export const MAX_IMPORT_ROWS = 1000;
export const MAX_IMPORT_CHARS = 100_000; // CSV tool call ke andar model ke context se guzarti hai, is liye chhoti
export const BATCH_SIZE = 50;
const MAX_FAILURES_SHOWN = 10;

// ───────────── CSV ─────────────

/** Ek CSV line ke fields. Quotes ("Lahore, Mart") aur "" (quote ke andar quote) samajhta hai. */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out.map((f) => f.trim());
}

/** Queue par jaane wali ek row: abhi sirf text. Asal jaanch consumer karta hai, aur ghalat row ko wajah ke saath "failed" likhta hai. */
export const RawRow = z.object({
  rowNo: z.number().int().positive(),
  fields: z.array(z.string().max(300)).max(10),
});
export type RawRow = z.infer<typeof RawRow>;

export type ParsedCsv = { ok: true; rows: RawRow[] } | { ok: false; error: string };

/** Header aur hadd check karo, aur khaali lines chhod kar rows nikaalo. Row ki tafseeli jaanch consumer mein. */
export function parseImportCsv(csv: string): ParsedCsv {
  if (csv.length > MAX_IMPORT_CHARS) return { ok: false, error: `The CSV is ${csv.length} characters; the limit is ${MAX_IMPORT_CHARS}. Split it into smaller imports.` };
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/);
  const header = parseCsvLine(lines[0] ?? "").map((h) => h.toLowerCase());
  if (header.join(",") !== CSV_HEADER.join(",")) {
    return { ok: false, error: `The first line must be exactly the header "${CSV_HEADER.join(",")}" (got "${(lines[0] ?? "").slice(0, 100)}").` };
  }
  const rows: RawRow[] = [];
  let rowNo = 0;
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    rowNo++;
    if (rowNo > MAX_IMPORT_ROWS) return { ok: false, error: `The CSV has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller imports.` };
    rows.push({ rowNo, fields: parseCsvLine(line).slice(0, 10).map((f) => f.slice(0, 300)) });
  }
  if (rows.length === 0) return { ok: false, error: "The CSV has a header but no rows." };
  return { ok: true, rows };
}

export function toBatches<T>(items: T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ───────────── Queue message ─────────────

/** Queue par jaane wala message: kis ke liye (tenant envelope), kaun sa import, aur us ki rows. */
export const ImportMessage = z.object({
  envelope: TenantEnvelope,
  importId: z.uuid(),
  rows: z.array(RawRow).min(1).max(BATCH_SIZE),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

// ───────────── Producer side (tool) ─────────────

export async function recordImport(db: Client, orgId: string, importId: string, userId: string, totalRows: number) {
  await db.query(`INSERT INTO imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, $4)`, [orgId, importId, userId, totalRows]);
}

export async function markImport(tenant: Tenant, importId: string, status: "refused" | "failed", reason: string) {
  await forTenant(tenant, (db) =>
    db.query(`UPDATE imports SET status = $3, reason = $4, updated_at = now() WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`, [
      tenant.orgId,
      importId,
      status,
      reason.slice(0, 500),
    ]),
  );
}

// ───────────── Consumer side ─────────────

/** Ek row ki jaanch: sahi shakal ho to order ka input, warna model/user ke liye wajah. */
export function validateRow(fields: string[], today: string): { ok: true; customer: string; orderDate: string; product: string; quantity: number } | { ok: false; error: string } {
  if (fields.length !== CSV_HEADER.length) return { ok: false, error: `Expected ${CSV_HEADER.length} columns, got ${fields.length}.` };
  const [customer, orderDate, product, qty] = fields as [string, string, string, string];
  if (!customer) return { ok: false, error: "Customer is empty." };
  if (!product) return { ok: false, error: "Product is empty." };
  if (!z.iso.date().safeParse(orderDate).success) return { ok: false, error: `Order date "${orderDate}" is not a real date in YYYY-MM-DD form.` };
  if (orderDate > today) return { ok: false, error: `Order date ${orderDate} is in the future.` };
  if (orderDate < "2000-01-01") return { ok: false, error: "Order date must be in 2000 or later." };
  if (!/^\d{1,5}$/.test(qty) || Number(qty) < 1 || Number(qty) > 10_000) return { ok: false, error: `Quantity "${qty}" must be a whole number from 1 to 10000.` };
  return { ok: true, customer, orderDate, product, quantity: Number(qty) };
}

/** Consumer ka natija: ack = message ho gaya (ya dobara chalane ka faida nahi), retry = baad mein dobara. */
export type BatchOutcome = "ack" | "retry";

/**
 * Ek queue message. Errors do qism ke:
 *   - dobara chalane se theek NAHI honge (ghalat message, import kisi aur company ka, user hata diya gaya, row ghalat):
 *     ack, aur natija database mein likho.
 *   - shayad theek ho jayein (database tak nahi pohanche, timeout): retry. Kuch dafa ke baad dead-letter queue.
 */
export async function processImportMessage(authDb: D1Database, body: unknown, today: string): Promise<BatchOutcome> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) {
    console.error("import: malformed message, dropped");
    return "ack";
  }
  const { envelope, importId, rows } = parsed.data;

  // Company ka database (tier) user ke bina bhi chahiye, taake "refused" likh sakein.
  const tenant = await tenantOfOrg(authDb, envelope.orgId);

  // Authority at run time: user abhi bhi is company ka member aur admin hai? Envelope par bharosa nahi.
  const ctx = await recheckEnvelope(authDb, envelope);
  // Step 20: aur company ka plan ABHI bhi background kaam deta hai? (subscription cancel ho sakti hai)
  const planStop = ctx && ctx.role === "admin" ? await backgroundStopReason(envelope.orgId) : null;
  if (!ctx || ctx.role !== "admin" || planStop) {
    const reason = !ctx
      ? "Stopped: the user who started this import is no longer a member of the company."
      : ctx.role !== "admin"
        ? "Stopped: the user who started this import is no longer an admin, and only admins may import orders."
        : planStop!;
    try {
      await markImport(tenant, importId, "refused", reason);
    } catch (err) {
      logDbError("import: could not mark refused", err, envelope);
      return "retry";
    }
    console.warn("import refused", { orgId: envelope.orgId, importId, requestId: envelope.requestId, reason });
    return "ack";
  }

  try {
    await forTenant(ctx, async (db) => {
      // Import isi company ka hai (RLS bhi yahi kehta hai) aur abhi chal raha hai?
      const imp = await db.query<{ status: string }>(`SELECT status FROM imports WHERE org_id = $1 AND import_id = $2`, [ctx.orgId, importId]);
      if (imp.rows.length === 0) {
        console.error("import: unknown import for this company, dropped", { orgId: ctx.orgId, importId });
        return;
      }
      if (imp.rows[0].status !== "queued") return; // refused/failed: baaqi rows kuch nahi karti

      for (const row of rows) {
        // Har row apne savepoint mein: ek row fail ho to sirf woh wapas, baaqi batch nahi.
        await db.query("SAVEPOINT row");
        // (import_id, row_no) pehle se likha hai = yeh message dobara aaya hai: row chhod do.
        const seen = await db.query(`SELECT 1 FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = $3`, [ctx.orgId, importId, row.rowNo]);
        if (seen.rows.length > 0) {
          await db.query("RELEASE SAVEPOINT row");
          continue;
        }
        const v = validateRow(row.fields, today);
        try {
          if (!v.ok) throw new OrderInputError(v.error);
          const order = await createOrder(db, ctx.orgId, { customer: v.customer, orderDate: v.orderDate, items: [{ product: v.product, quantity: v.quantity }] });
          // Order aur row ka natija ek hi transaction mein. Agar wahi message isi waqt kahin aur bhi chal raha ho,
          // to yahan primary key takrayegi, poora batch rollback hoga (yeh order bhi), aur retry par row "seen" milegi.
          await db.query(`INSERT INTO import_rows (org_id, import_id, row_no, ok, order_no) VALUES ($1, $2, $3, true, $4)`, [
            ctx.orgId,
            importId,
            row.rowNo,
            order.orderNo,
          ]);
          await db.query("RELEASE SAVEPOINT row");
        } catch (err) {
          if (!(err instanceof OrderInputError)) throw err; // database ki ghalti: poora batch retry
          // Order wapas, phir row ko "failed" wajah ke saath likho (yeh bhi ek dafa hi).
          await db.query("ROLLBACK TO SAVEPOINT row");
          await db.query(`INSERT INTO import_rows (org_id, import_id, row_no, ok, error) VALUES ($1, $2, $3, false, $4) ON CONFLICT DO NOTHING`, [
            ctx.orgId,
            importId,
            row.rowNo,
            err.message.slice(0, 300),
          ]);
          await db.query("RELEASE SAVEPOINT row");
        }
      }
      await db.query(`UPDATE imports SET updated_at = now() WHERE org_id = $1 AND import_id = $2`, [ctx.orgId, importId]);
    });
    return "ack";
  } catch (err) {
    // Transaction rollback ho chuka: is batch ki koi row likhi nahi gayi, retry par sab dobara.
    logDbError("import batch failed, will retry", err, ctx);
    return "retry";
  }
}

/**
 * Dead-letter queue ka consumer: kai retries ke baad bhi jo batch na chala, us ki bachi hui rows "failed" likho,
 * taake import hamesha khatam ho aur get_import_status atka na rahe.
 */
export async function processDeadLetter(authDb: D1Database, body: unknown): Promise<BatchOutcome> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) return "ack";
  const { envelope, importId, rows } = parsed.data;
  const tenant = await tenantOfOrg(authDb, envelope.orgId);
  try {
    await forTenant(tenant, (db) =>
      db.query(
        `INSERT INTO import_rows (org_id, import_id, row_no, ok, error)
         SELECT $1, $2, r, false, 'Could not be processed after several retries. Import this row again later.'
           FROM unnest($3::int[]) AS r
          WHERE EXISTS (SELECT 1 FROM imports WHERE org_id = $1 AND import_id = $2)
         ON CONFLICT DO NOTHING`,
        [envelope.orgId, importId, rows.map((r) => r.rowNo)],
      ),
    );
    return "ack";
  } catch (err) {
    logDbError("import dead letter failed", err, envelope);
    return "retry";
  }
}

// ───────────── get_import_status ─────────────

export type ImportStatus = {
  importId: string;
  status: "queued" | "refused" | "failed";
  finished: boolean;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  rowsPending: number;
  failures: { row: number; error: string }[];
  failureReasons: { error: string; rows: number }[];
  reason: string | null;
  createdAt: string;
};

/** Sirf caller ki company (RLS + WHERE) aur caller ke apne imports (created_by). Bina ID ke: aakhri import. */
export async function importStatus(db: Client, orgId: string, userId: string, importId: string | undefined): Promise<ImportStatus | null> {
  const imp = await db.query<{ import_id: string; status: ImportStatus["status"]; total_rows: number; reason: string | null; created_at: Date }>(
    `SELECT import_id, status, total_rows, reason, created_at FROM imports
      WHERE org_id = $1 AND created_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, userId, importId ?? null],
  );
  if (imp.rows.length === 0) return null;
  const i = imp.rows[0];
  const counts = await db.query<{ done: number; failed: number }>(
    `SELECT count(*) FILTER (WHERE ok)::int AS done, count(*) FILTER (WHERE NOT ok)::int AS failed
       FROM import_rows WHERE org_id = $1 AND import_id = $2`,
    [orgId, i.import_id],
  );
  const failures = await db.query<{ row_no: number; error: string }>(
    `SELECT row_no, error FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT ok ORDER BY row_no LIMIT ${MAX_FAILURES_SHOWN}`,
    [orgId, i.import_id],
  );
  // Bahut failures hon to har row nahi, wajah ke hisaab se ginti (response chhota rahe).
  const reasons = await db.query<{ error: string; rows: number }>(
    `SELECT regexp_replace(error, '"[^"]*"', '"…"', 'g') AS error, count(*)::int AS rows
       FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT ok GROUP BY 1 ORDER BY 2 DESC LIMIT 5`,
    [orgId, i.import_id],
  );
  const { done, failed } = counts.rows[0];
  const pending = Math.max(0, i.total_rows - done - failed);
  return {
    importId: i.import_id,
    status: i.status,
    finished: i.status !== "queued" || pending === 0,
    totalRows: i.total_rows,
    rowsDone: done,
    rowsFailed: failed,
    rowsPending: i.status === "queued" ? pending : 0,
    failures: failures.rows.map((f) => ({ row: f.row_no, error: f.error })),
    failureReasons: reasons.rows,
    reason: i.reason,
    createdAt: i.created_at.toISOString(),
  };
}
