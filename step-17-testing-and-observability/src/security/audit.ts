import { forTenant } from "../db";
import { logError, logInfo } from "../observability/log";
import type { TenantContext, WithAuth } from "../tenant";

// The audit log (step 16): who called which tool, when, and what happened.
//
// - Every call: one JSON line in the Workers logs ("tool_call").
// - Every call of a tool that can change something: also one row in Neon's
//   tool_audit table (db/migrations/0017), under row-level security, which
//   the connector role can add to but never change or delete.
//
// Neither ever holds the arguments, a token, a secret or personal data: only
// the company, user, request id, tool, outcome, a short server-chosen reason
// and the duration.

export type Outcome = "ok" | "error" | "refused" | "confirmation_required";

/**
 * Lets a tool say WHY its result is what it is (a refusal, a confirmation),
 * without adding anything to the result the client sees. Keyed on the result
 * object itself, so it lives exactly as long as the result.
 */
const notes = new WeakMap<object, { outcome: Outcome; detail: string }>();

export function noteOutcome<T extends object>(result: T, outcome: Outcome, detail: string): T {
  notes.set(result, { outcome, detail: detail.slice(0, 64) });
  return result;
}

/** The outcome of a finished call, from its note or its shape. */
export function outcomeOf(result: unknown): { outcome: Outcome; detail: string | null } {
  if (result && typeof result === "object") {
    const note = notes.get(result);
    if (note) return note;
    if ((result as { resultType?: unknown }).resultType === "input_required") return { outcome: "confirmation_required", detail: null };
    if ((result as { isError?: unknown }).isError === true) return { outcome: "error", detail: null };
  }
  return { outcome: "ok", detail: null };
}

export interface AuditEntry {
  tool: string;
  outcome: Outcome;
  detail: string | null;
  durationMs: number;
  write: boolean;
}

/** Writes the log line, and for a write tool the tool_audit row. Never throws. */
export async function audit(ctx: WithAuth, tenant: TenantContext, entry: AuditEntry): Promise<void> {
  logInfo("tool_call", {
    org: tenant.orgId,
    user: tenant.userId,
    requestId: tenant.requestId,
    tier: tenant.tier,
    tool: entry.tool,
    write: entry.write,
    outcome: entry.outcome,
    // The reason for a refusal or a confirmation, or "exception": chosen by
    // the server, never text from the caller.
    detail: entry.detail,
    durationMs: entry.durationMs,
  });
  if (!entry.write) return;
  try {
    await forTenant(
      ctx,
      (query, caller) =>
        query(
          `insert into tool_audit (org_id, user_id, request_id, tool, outcome, detail, duration_ms)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [caller.orgId, caller.userId, caller.requestId, entry.tool, entry.outcome, entry.detail, Math.max(0, Math.round(entry.durationMs))],
        ),
      { write: true },
    );
  } catch (error) {
    // The call itself already happened; losing its audit row is logged loudly
    // (and alerted on in step 17), but never turns a done action into an error.
    logError("audit_write_failed", { org: tenant.orgId, requestId: tenant.requestId, tool: entry.tool, error: (error as Error)?.name ?? "Error" });
  }
}
