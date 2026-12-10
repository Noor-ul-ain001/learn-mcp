import { DatabaseError, TenantDatabaseMissing } from "../db";
import { planAllows } from "../billing/store";
import { companyPlacement, currentMembership, type TenantContext, type TenantEnvelope } from "../tenant";
import { requestDelivery } from "../events/outbox";
import { importMessageSchema } from "./contracts";
import { failRows, ImportNotFound, processBatch, refuseImport } from "./store";

// The two queue consumers of the order import (step 12). They run in this
// same Worker, with no /mcp request and no token: everything they know comes
// from the message. So nothing in it is trusted as it stands:
//
// - the body is checked against its Zod schema;
// - the company and user come from the tenant envelope, and before each batch
//   the user's CURRENT membership and role are read again from the sign-in
//   database (AGENTS.md, "Authority at run time"): an admin removed or demoted
//   since starting the import stops it, with a reason, and no order is made;
// - the import must exist in THAT company (row-level security and org_id),
//   so a message can't write into another company.

/** Delay before a retried batch, growing with each attempt (seconds). */
const retryDelay = (attempts: number) => Math.min(300, 10 * 2 ** (attempts - 1));

function log(event: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ event, ...fields }));
}

/** Who the work runs as, from the envelope and a fresh look at the sign-in database. */
async function resolve(db: D1Database, tenant: TenantEnvelope): Promise<{ caller: TenantContext; mayImport: boolean; reason: string } | null> {
  const membership = await currentMembership(db, tenant.userId, tenant.orgId);
  if (membership) {
    const caller: TenantContext = { ...tenant, role: membership.role, tier: membership.tier, database: membership.database };
    if (membership.role !== "admin") {
      return { caller, mayImport: false, reason: "Stopped: the person who started this import is no longer an admin of the company, so the rows left were not imported." };
    }
    // Step 20: the plan as it is NOW. A cancellation or downgrade while the
    // import waits in the queue stops it here, before any more rows are written.
    if (!(await planAllows(caller, "imports"))) {
      return { caller, mayImport: false, reason: "Stopped: the company's plan no longer includes bulk imports (it was cancelled or downgraded), so the rows left were not imported." };
    }
    return { caller, mayImport: true, reason: "" };
  }
  // Removed from the company (or it was deleted). Still record why the import
  // stopped, in the company's own data, but make no order.
  const placement = await companyPlacement(db, tenant.orgId);
  if (!placement) return null;
  return {
    caller: { ...tenant, role: "member", ...placement },
    mayImport: false,
    reason: "Stopped: the person who started this import is no longer a member of the company, so the rows left were not imported.",
  };
}

export async function handleImportBatch(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const parsed = importMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      // Retrying can't fix a malformed message.
      log("import_message_malformed", { id: message.id });
      message.ack();
      continue;
    }
    const { tenant, importId, batch: number, rows } = parsed.data;
    const fields = { orgId: tenant.orgId, requestId: tenant.requestId, importId, batch: number, attempt: message.attempts };
    try {
      const who = await resolve(env.AUTH_DB, tenant);
      if (!who) {
        log("import_company_gone", fields);
        message.ack();
        continue;
      }
      if (!who.mayImport) {
        await refuseImport(who.caller, importId, who.reason);
        log("import_refused", { ...fields, userId: tenant.userId });
        message.ack();
        continue;
      }
      const result = await processBatch(who.caller, importId, rows);
      log("import_batch_done", { ...fields, ...result });
      // Step 15: the imported orders' events are in the outbox; deliver them.
      if (result.created > 0) await requestDelivery(who.caller);
      message.ack();
    } catch (error) {
      if (error instanceof ImportNotFound) {
        // Not in this company: never retried, never written anywhere else.
        log("import_not_found", fields);
        message.ack();
      } else {
        // The database or the sign-in database was unreachable (DatabaseError,
        // a D1 error) or the company's database isn't bound yet
        // (TenantDatabaseMissing): all can pass, so try the batch again later.
        // After max_retries it goes to the dead-letter queue.
        const kind = error instanceof DatabaseError || error instanceof TenantDatabaseMissing ? (error as Error).name : "Error";
        log("import_batch_retry", { ...fields, error: kind });
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      }
    }
  }
}

/**
 * The dead-letter queue's consumer: a batch that failed every retry. Its rows
 * are recorded as failed so the import finishes and the user sees why. It
 * writes only the import's own records, never an order, so it needs no role:
 * it runs as the service, and the log says so.
 */
export async function handleDeadLetters(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const parsed = importMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      message.ack();
      continue;
    }
    const { tenant, importId, rows } = parsed.data;
    try {
      const placement = await companyPlacement(env.AUTH_DB, tenant.orgId);
      if (placement) {
        const caller: TenantContext = { ...tenant, role: "member", ...placement };
        const failed = await failRows(caller, importId, rows.map((r) => r.line), "this row could not be imported after several tries (the database was unavailable). Import it again.");
        log("import_dead_letter", { orgId: tenant.orgId, requestId: tenant.requestId, importId, rowsFailed: failed, actor: "service:import-dead-letter" });
      }
      message.ack();
    } catch (error) {
      if (error instanceof ImportNotFound) message.ack();
      else message.retry({ delaySeconds: 60 });
    }
  }
}
