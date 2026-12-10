import { env } from "cloudflare:workers";
import { forTenant } from "../db";
import { inSpan } from "../observability/trace";
import { cancelPurchaseOrder, createPurchaseOrder, poCard, setWorkflowId, type NewPurchaseOrder } from "../inventory/store";
import { readSettings } from "../settings";
import { tenantEnvelope, tenantFrom, type WithAuth } from "../tenant";
import type { PoCard } from "../widgets/contracts";
import { DECISION_EVENT, DELIVERY_EVENT, type Decision, type PoParams } from "./contracts";

// Raising a purchase order and starting its approval Workflow, shared by
// create_purchase_order (the reorder form, or the model directly) and
// submit_po_draft (the draft built over several messages).

/**
 * Creates the order (or finds it again by its request key), starts its
 * approval run if it is new, and returns its card. If the run can't be
 * started, the order is cancelled again, so no order waits for an approval
 * that can never arrive.
 */
export async function raisePurchaseOrder(ctx: WithAuth, input: NewPurchaseOrder): Promise<{ card: PoCard; created: boolean }> {
  const { settings } = await readSettings(ctx);
  const po = await forTenant(ctx, (query, caller) => createPurchaseOrder(query, caller, input), { write: true });
  if (po.created) {
    const tenant = tenantFrom(ctx);
    // The run's id is random: nothing about it can be guessed or chosen by a caller.
    const workflowId = `po-${crypto.randomUUID()}`;
    const params: PoParams = { tenant: tenantEnvelope(tenant), poId: po.poId, poNumber: po.poNumber, reminderDays: settings.deliveryReminderDays };
    try {
      await inSpan("workflow.create po-approval", { "stockroom.org": tenant.orgId }, () => env.PO_APPROVAL.create({ id: workflowId, params }));
      await forTenant(ctx, (query, caller) => setWorkflowId(query, caller.orgId, po.poId, workflowId), { write: true });
    } catch (error) {
      await forTenant(ctx, (query, caller) => cancelPurchaseOrder(query, caller, po.poNumber, "The approval process could not be started. Raise the order again."), { write: true }).catch(() => {});
      throw error;
    }
  }
  const card = await forTenant(ctx, (query, caller) => poCard(query, caller, po.poNumber, settings.currency));
  return { card: card!, created: po.created };
}

/** Wakes a purchase order's run with a decision or a delivery. Never throws: the database already holds the truth. */
export async function notifyRun(workflowId: string | null, event: { type: typeof DECISION_EVENT; payload: Decision } | { type: typeof DELIVERY_EVENT; payload: { by: string } }): Promise<boolean> {
  if (!workflowId) return false;
  try {
    await (await env.PO_APPROVAL.get(workflowId)).sendEvent(event);
    return true;
  } catch {
    return false;
  }
}
