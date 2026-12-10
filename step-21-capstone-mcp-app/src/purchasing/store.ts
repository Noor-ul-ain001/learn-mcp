import { withTenant } from "../db";
import type { TenantContext } from "../tenant";
import type { PoStatus } from "../widgets/contracts";

// The writes the approval Workflow makes, each in its own withTenant()
// transaction (row-level security, the company set per transaction). Each
// one moves the order on only from the status it expects, so a retried step
// (Workflows retry a failed step) or a late event changes nothing twice.

const clip = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text);

export async function poStatus(caller: TenantContext, poId: number): Promise<PoStatus | null> {
  const rows = await withTenant(caller, (query) => query<{ status: PoStatus }>("select status from purchase_orders where org_id = $1 and po_id = $2", [caller.orgId, poId]));
  return rows[0]?.status ?? null;
}

/** Approved and sent: the expected date is today plus the supplier's lead time. */
export async function markSent(caller: TenantContext, poId: number, approverId: string): Promise<boolean> {
  const rows = await withTenant(
    caller,
    (query) =>
      query(
        `update purchase_orders po
            set status = 'sent', decided_by = $3, decided_at = now(), sent_at = now(), reason = null, updated_at = now(),
                expected_on = current_date + s.lead_time_days
           from suppliers s
          where po.org_id = $1 and po.po_id = $2 and po.status = 'pending_approval'
            and s.org_id = po.org_id and s.supplier_id = po.supplier_id
          returning po.po_id`,
        [caller.orgId, poId, approverId],
      ),
    { write: true },
  );
  return rows.length > 0;
}

/** Closes a pending order (rejected or expired), with the reason. */
export async function closePending(caller: TenantContext, poId: number, status: "rejected" | "expired", reason: string, by: string | null): Promise<boolean> {
  const rows = await withTenant(
    caller,
    (query) =>
      query(
        `update purchase_orders set status = $3, reason = $4, decided_by = coalesce($5, decided_by), decided_at = case when $5::text is null then decided_at else now() end, updated_at = now()
          where org_id = $1 and po_id = $2 and status = 'pending_approval' returning po_id`,
        [caller.orgId, poId, status, clip(reason), by],
      ),
    { write: true },
  );
  return rows.length > 0;
}

/** Notes why a decision was ignored, leaving the order waiting. */
export async function noteWhilePending(caller: TenantContext, poId: number, reason: string): Promise<void> {
  await withTenant(caller, (query) => query("update purchase_orders set reason = $3, updated_at = now() where org_id = $1 and po_id = $2 and status = 'pending_approval'", [caller.orgId, poId, clip(reason)]), { write: true });
}

/** Records the n-th delivery reminder on an order that is still sent. */
export async function recordReminder(caller: TenantContext, poId: number, n: number, reason: string): Promise<boolean> {
  const rows = await withTenant(
    caller,
    (query) =>
      query("update purchase_orders set reminders = $3, reason = $4, updated_at = now() where org_id = $1 and po_id = $2 and status = 'sent' returning po_id", [caller.orgId, poId, n, clip(reason)]),
    { write: true },
  );
  return rows.length > 0;
}
