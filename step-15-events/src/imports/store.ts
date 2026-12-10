import { ToolInputError, withTenant, type TenantQuery } from "../db";
import { todayUtc } from "../sales/filters";
import type { TenantContext } from "../tenant";
import { saveOrder } from "../tools/create-order";
import { importRowSchema, type ImportStatus, type RawRow } from "./contracts";

// Every read and write of an import, each in one withTenant() transaction
// (row-level security, the company set per transaction). Used by the tools
// and by the queue consumers.

const MAX_LISTED_FAILURES = 20;
const clip = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text);

/**
 * Thrown when a message names an import that its company (and user) doesn't
 * have: never retried. A ToolInputError, so withTenant() rolls back and
 * passes it through as it is, instead of turning it into a (retryable)
 * DatabaseError.
 */
export class ImportNotFound extends ToolInputError {
  constructor() {
    super("The import named in the message does not exist in its company.");
    this.name = "ImportNotFound";
  }
}

/** Records a new import for the caller's company. Returns its id. */
export async function createImport(caller: TenantContext, totalRows: number, label: string | null): Promise<string> {
  const importId = crypto.randomUUID();
  await withTenant(
    caller,
    (query) =>
      query("insert into imports (org_id, import_id, started_by, label, total_rows) values ($1, $2, $3, $4, $5)", [caller.orgId, importId, caller.userId, label, totalRows]),
    { write: true },
  );
  return importId;
}

/** Marks a still-running import refused, with a reason the user will read. */
export async function refuseImport(caller: TenantContext, importId: string, reason: string): Promise<void> {
  await withTenant(
    caller,
    (query) =>
      query("update imports set status = 'refused', refused_reason = $3, finished_at = now() where org_id = $1 and import_id = $2 and started_by = $4 and status = 'queued'", [
        caller.orgId,
        importId,
        clip(reason),
        caller.userId,
      ]),
    { write: true },
  );
}

/** Marks the import done once every row has a result. */
async function finishIfComplete(query: TenantQuery, orgId: string, importId: string): Promise<void> {
  await query(
    `update imports i set status = 'done', finished_at = now()
      where i.org_id = $1 and i.import_id = $2 and i.status = 'queued'
        and (select count(*) from import_rows r where r.org_id = i.org_id and r.import_id = i.import_id) = i.total_rows`,
    [orgId, importId],
  );
}

/**
 * Locks one import for this transaction, so two deliveries of its messages
 * take turns, and returns its status. The import must be in the envelope's
 * company AND started by the envelope's user; anything else is "not found".
 */
async function lockImport(query: TenantQuery, caller: TenantContext, importId: string): Promise<string> {
  await query("select pg_advisory_xact_lock(hashtextextended('import:' || $1 || ':' || $2, 0))", [caller.orgId, importId]);
  const [row] = await query<{ status: string }>("select status from imports where org_id = $1 and import_id = $2 and started_by = $3", [caller.orgId, importId, caller.userId]);
  if (!row) throw new ImportNotFound();
  return row.status;
}

export interface BatchResult {
  created: number;
  failed: number;
  /** Rows already recorded by an earlier delivery of the same message. */
  skipped: number;
}

/**
 * Turns one message's rows into orders, in ONE transaction. Each row's result
 * goes into import_rows in the same transaction as its order, keyed by
 * (import, line), so a redelivered message finds its rows recorded and skips
 * them: at-least-once delivery, exactly-once orders.
 *
 * A bad row (a made-up customer, a date in the future) is rolled back to its
 * own savepoint and recorded as failed with a reason; the other rows go on.
 * A database error throws, rolling the whole batch back for the queue to retry.
 */
export async function processBatch(caller: TenantContext, importId: string, rows: RawRow[]): Promise<BatchResult> {
  return withTenant(
    caller,
    async (query) => {
      const status = await lockImport(query, caller, importId);
      if (status !== "queued") return { created: 0, failed: 0, skipped: rows.length };

      const done = new Set(
        (await query<{ row_no: number }>("select row_no from import_rows where org_id = $1 and import_id = $2 and row_no = any($3::int[])", [caller.orgId, importId, rows.map((r) => r.line)])).map(
          (r) => r.row_no,
        ),
      );
      const record = (line: number, ok: boolean, orderNo: string | null, reason: string | null) =>
        query("insert into import_rows (org_id, import_id, row_no, ok, order_no, reason) values ($1, $2, $3, $4, $5, $6)", [caller.orgId, importId, line, ok, orderNo, reason && clip(reason)]);

      const result: BatchResult = { created: 0, failed: 0, skipped: 0 };
      for (const raw of rows) {
        if (done.has(raw.line)) {
          result.skipped++;
          continue;
        }
        const row = importRowSchema.safeParse(raw);
        if (!row.success) {
          await record(raw.line, false, null, `Line ${raw.line}: ${row.error.issues.map((i) => i.message).join("; ")}.`);
          result.failed++;
          continue;
        }
        if (row.data.order_date > todayUtc() || row.data.order_date < "2000-01-01") {
          await record(raw.line, false, null, `Line ${raw.line}: the order_date ${row.data.order_date} must be between 2000-01-01 and today.`);
          result.failed++;
          continue;
        }
        await query("savepoint import_row", []);
        try {
          const saved = await saveOrder(query, caller, { customer: row.data.customer, items: [{ product: row.data.product, quantity: row.data.quantity }], date: row.data.order_date });
          await query("release savepoint import_row", []);
          await record(raw.line, true, saved.order_no, null);
          result.created++;
        } catch (error) {
          if (!(error instanceof ToolInputError)) throw error; // the database: retry the whole batch
          await query("rollback to savepoint import_row", []);
          await record(raw.line, false, null, `Line ${raw.line}: ${error.message}`);
          result.failed++;
        }
      }
      await finishIfComplete(query, caller.orgId, importId);
      return result;
    },
    { write: true },
  );
}

/**
 * For a message that ran out of retries (the dead-letter queue): records every
 * row it carried that has no result yet as failed, so the import still
 * finishes instead of waiting forever. Writes no orders.
 */
export async function failRows(caller: TenantContext, importId: string, lines: number[], reason: string): Promise<number> {
  return withTenant(
    caller,
    async (query) => {
      const status = await lockImport(query, caller, importId);
      if (status !== "queued") return 0;
      const inserted = await query(
        `insert into import_rows (org_id, import_id, row_no, ok, reason)
         select $1, $2, line, false, 'Line ' || line || ': ' || $4
         from unnest($3::int[]) as line
         on conflict (org_id, import_id, row_no) do nothing
         returning row_no`,
        [caller.orgId, importId, lines, clip(reason)],
      );
      await finishIfComplete(query, caller.orgId, importId);
      return inserted.length;
    },
    { write: true },
  );
}

/** One import's progress, if the caller started it; otherwise null ("not found", whoever started it). */
export async function importStatus(caller: TenantContext, importId: string | null): Promise<ImportStatus | null> {
  return withTenant(caller, async (query) => {
    const [imp] = await query<{ import_id: string; label: string | null; status: ImportStatus["status"]; total_rows: number; refused_reason: string | null; started_at: string; finished_at: string | null }>(
      `select import_id::text, label, status, total_rows, refused_reason,
              to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as started_at,
              to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as finished_at
         from imports
        where org_id = $1 and started_by = $2 and ($3::uuid is null or import_id = $3::uuid)
        order by created_at desc
        limit 1`,
      [caller.orgId, caller.userId, importId],
    );
    if (!imp) return null;
    const [counts] = await query<{ done: number; failed: number }>(
      "select count(*) filter (where ok)::int as done, count(*) filter (where not ok)::int as failed from import_rows where org_id = $1 and import_id = $2",
      [caller.orgId, imp.import_id],
    );
    const failures = await query<{ line: number; reason: string }>(
      "select row_no as line, reason from import_rows where org_id = $1 and import_id = $2 and not ok order by row_no limit $3",
      [caller.orgId, imp.import_id, MAX_LISTED_FAILURES],
    );
    const waiting = imp.status === "queued" ? imp.total_rows - counts!.done - counts!.failed : 0;
    return {
      ...imp,
      finished: imp.status !== "queued",
      rows_done: counts!.done,
      rows_failed: counts!.failed,
      rows_waiting: waiting,
      failures,
      more_failures: Math.max(0, counts!.failed - failures.length),
    };
  });
}
