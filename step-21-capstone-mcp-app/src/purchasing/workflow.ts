import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { planAllows } from "../billing/store";
import { companyPlacement, currentMembership, type TenantContext, type TenantEnvelope } from "../tenant";
import { APPROVAL_TIMEOUT, DECISION_EVENT, decisionSchema, DELIVERY_EVENT, MAX_DECISIONS, MAX_REMINDERS, poParamsSchema, type Decision, type PoParams } from "./contracts";
import { closePending, markSent, noteWhilePending, poStatus, recordReminder } from "./store";

// The purchase-order approval Workflow (the "multi-step job with waiting"
// extra, taught in step 13). One run per purchase order:
//
//   1. check the person who raised it is still in the company, and the plan
//      still includes purchasing;
//   2. wait (for days if need be, using no CPU) for a manager's decision;
//   3. right before sending, read the approver's role from the sign-in
//      database AGAIN: a manager demoted since they pressed approve is not a
//      manager now (AGENTS.md, "Authority at run time");
//   4. once sent, wait for the delivery, recording a reminder every few days
//      until it arrives or the reminders run out.
//
// Each step.do() result is saved, so a crash or redeploy resumes at the last
// finished step. Every write moves the order on only from the status it
// expects (src/purchasing/store.ts), so a retried step changes nothing twice.
// The run carries the tenant envelope (company, user, request), never a role.

const RETRY: WorkflowStepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };

/** The company's database for this run; the role is not needed to write the order's status. */
const runAs = (tenant: TenantEnvelope, placement: Pick<TenantContext, "tier" | "database">): TenantContext => ({ ...tenant, role: "member", ...placement });

export type PoRunEnd = "sent_and_received" | "sent_reminders_stopped" | "rejected" | "cancelled" | "expired" | "refused" | "closed";

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoParams> {
  async run(event: Readonly<WorkflowEvent<PoParams>>, step: WorkflowStep): Promise<{ poNumber: string; end: PoRunEnd }> {
    const { tenant, poId, poNumber, reminderDays } = poParamsSchema.parse(event.payload);

    // 1. The requester and the plan, as they are now.
    const start = await step.do("check the requester", RETRY, async () => {
      const member = await currentMembership(this.env.AUTH_DB, tenant.userId, tenant.orgId);
      const placement = member ?? (await companyPlacement(this.env.AUTH_DB, tenant.orgId));
      if (!placement) return { ok: false, tier: "shared" as const, database: null };
      const as = runAs(tenant, placement);
      if (!member) {
        await closePending(as, poId, "rejected", "Stopped: the person who raised this order is no longer a member of the company.", null);
        return { ok: false, tier: placement.tier, database: placement.database };
      }
      if (!(await planAllows(as, "purchasing"))) {
        await closePending(as, poId, "rejected", "Stopped: the company's plan no longer includes purchasing.", null);
        return { ok: false, tier: placement.tier, database: placement.database };
      }
      return { ok: true, tier: placement.tier, database: placement.database };
    });
    if (!start.ok) return { poNumber, end: "refused" };
    const as = runAs(tenant, start);

    // 2 and 3. Wait for a decision, and check it before acting on it.
    let sent = false;
    for (let attempt = 1; attempt <= MAX_DECISIONS && !sent; attempt++) {
      let payload: unknown;
      try {
        payload = (await step.waitForEvent<Decision>(`wait for a decision ${attempt}`, { type: DECISION_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
      } catch {
        await step.do("expire", RETRY, async () => {
          await closePending(as, poId, "expired", `No manager approved it within ${APPROVAL_TIMEOUT}. Raise a new purchase order if the goods are still needed.`, null);
        });
        return { poNumber, end: "expired" };
      }
      const outcome = await step.do(`apply decision ${attempt}`, RETRY, async (): Promise<"sent" | "rejected" | "cancelled" | "ignored" | "closed"> => {
        const status = await poStatus(as, poId);
        // Cancelled (or otherwise closed) meanwhile: nothing left to decide.
        if (status !== "pending_approval") return status === "cancelled" ? "cancelled" : "closed";
        const parsed = decisionSchema.safeParse(payload);
        if (!parsed.success || parsed.data.decision === "cancelled") return "ignored";
        const approver = await currentMembership(this.env.AUTH_DB, parsed.data.by, tenant.orgId);
        if (approver?.role !== "admin") {
          await noteWhilePending(as, poId, "A decision was ignored: the person who made it is no longer a manager of the company. A manager can decide again.");
          return "ignored";
        }
        if (parsed.data.decision === "reject") {
          await closePending(as, poId, "rejected", parsed.data.reason ?? "Rejected by a manager.", parsed.data.by);
          return "rejected";
        }
        if (!(await currentMembership(this.env.AUTH_DB, tenant.userId, tenant.orgId))) {
          await closePending(as, poId, "rejected", "Not sent: the person who raised this order is no longer a member of the company.", parsed.data.by);
          return "rejected";
        }
        // An approval can come days later; the plan may have ended since.
        if (!(await planAllows(as, "purchasing"))) {
          await closePending(as, poId, "rejected", "Not sent: the company's plan no longer includes purchasing.", parsed.data.by);
          return "rejected";
        }
        return (await markSent(as, poId, parsed.data.by)) ? "sent" : "closed";
      });
      if (outcome === "rejected" || outcome === "cancelled" || outcome === "closed") return { poNumber, end: outcome };
      sent = outcome === "sent";
    }
    if (!sent) return { poNumber, end: "closed" };

    // 4. Wait for the delivery, reminding every few days.
    for (let n = 1; n <= MAX_REMINDERS; n++) {
      try {
        await step.waitForEvent(`wait for the delivery ${n}`, { type: DELIVERY_EVENT, timeout: `${reminderDays} days` });
        const status = await step.do(`check the delivery ${n}`, RETRY, () => poStatus(as, poId));
        if (status === "received") return { poNumber, end: "sent_and_received" };
        if (status !== "sent") return { poNumber, end: status === "cancelled" ? "cancelled" : "closed" };
      } catch {
        const stillSent = await step.do(`reminder ${n}`, RETRY, () =>
          recordReminder(as, poId, n, `Reminder ${n} of ${MAX_REMINDERS}: no delivery recorded yet. Chase the supplier, then record it with receive_delivery.`),
        );
        if (!stillSent) return { poNumber, end: "closed" };
      }
    }
    return { poNumber, end: "sent_reminders_stopped" };
  }
}
