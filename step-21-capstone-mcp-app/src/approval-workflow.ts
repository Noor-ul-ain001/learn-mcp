// Extra: Cloudflare Workflow. Ek purchase request ki poori zindagi, jo dino tak chal sakti hai:
//
//   1. check requester   jis ne request banayi woh abhi bhi company ka member hai? (warna refused)
//   2. har approval step manager (aur total finance threshold se upar ho to phir finance). Har step par intezar
//                        (step.waitForEvent, koi CPU ya paisa nahi). approval_hours guzar jayein to ek reminder
//                        (approval.overdue event) aur utna hi aur intezar; phir bhi nahi to request expired.
//                        Faisla aaye to approver ka role ABHI D1 se dobara (authority at run time): demote ho gaya
//                        ya requester khud ho to refused. Reject = rejected.
//   3. place order       budget check aur PO + shipment, ek transaction mein (department ki row lock). Event po.approved.
//   4. wait delivery     receive_shipment "delivered" bhejta hai. ETA guzar jaye to har hafte shipment.delayed event
//                        (reminder), 8 hafton tak.
//
// Kyun Workflow (aur Queue ya Durable Object alarm nahi): ek hi job ke ordered steps, dino ka intezar, har step ke
// retries, aur ek status jo model dekh sakta hai. Har step ka nateeja Neon mein (source of truth), Workflow sirf chalata hai.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { getSettings } from "./company";
import { emit } from "./events";
import { approvalState, expireStep, markReminded, openStep, placeOrder, setRequestStatus, shipmentDetail } from "./supply";
import { recheckEnvelope, tenantOfOrg, TenantEnvelope } from "./tenant";

export const ApprovalParams = z.object({ envelope: TenantEnvelope, requestId: z.uuid() });
export type ApprovalParams = z.infer<typeof ApprovalParams>;

export const DecisionPayload = z.object({ step: z.number().int(), approverId: z.string().min(1), requestId: z.string(), decision: z.enum(["approved", "rejected"]) });
export type DecisionPayload = z.infer<typeof DecisionPayload>;
export const DELIVERED_EVENT = "delivered";
export const decisionEvent = (step: number) => `decision-${step}`;

const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;
const DELIVERY_WEEKS = 8;

export class ApprovalWorkflow extends WorkflowEntrypoint<Env, ApprovalParams> {
  async run(event: WorkflowEvent<ApprovalParams>, step: WorkflowStep): Promise<{ status: string; reason?: string }> {
    const { envelope, requestId } = ApprovalParams.parse(event.payload);
    const tenant = await step.do("find company database", DB_STEP, () => tenantOfOrg(this.env.AUTH_DB, envelope.orgId));
    const stop = async (status: "refused" | "rejected" | "expired", reason: string) => {
      await step.do(`mark ${status}`, DB_STEP, () => setRequestStatus(tenant, requestId, status, reason));
      return { status, reason };
    };

    const starter = await step.do("check requester", DB_STEP, async () => (await recheckEnvelope(this.env.AUTH_DB, envelope)) !== null);
    if (!starter) return stop("refused", "Stopped: the person who raised this request is no longer a member of the company.");
    const hours = await step.do("read approval window", DB_STEP, async () => (await getSettings(tenant)).settings.approvalHours);
    const state = await step.do("read approval chain", DB_STEP, () => approvalState(tenant, requestId));

    for (const s of state.steps) {
      if (s.step_no > 1) await step.do(`open step ${s.step_no}`, DB_STEP, () => openStep(tenant, requestId, s.step_no));
      let decision: DecisionPayload | null = null;
      for (let attempt = 1; attempt <= 2 && !decision; attempt++) {
        try {
          const ev = await step.waitForEvent<DecisionPayload>(`wait for ${s.approver_role} (step ${s.step_no}, try ${attempt})`, {
            type: decisionEvent(s.step_no),
            timeout: `${hours} hours`,
          });
          decision = DecisionPayload.parse(ev.payload);
        } catch {
          if (attempt === 1) {
            // Reminder: event (poll ya webhook) jo approvers ko batata hai ke request ruki hui hai.
            await step.do(`remind step ${s.step_no}`, DB_STEP, async () => {
              await markReminded(tenant, requestId, s.step_no);
              const ctx = await recheckEnvelope(this.env.AUTH_DB, envelope);
              if (ctx) {
                await emit(this.env.EVENTS, ctx, {
                  eventId: `approval.overdue:${requestId}:${s.step_no}`,
                  name: "approval.overdue",
                  timestamp: new Date().toISOString(),
                  data: { requestNo: state.request?.request_no ?? "", step: s.step_no, waitingFor: s.approver_role, hours },
                });
              }
            });
          }
        }
      }
      if (!decision) {
        await step.do(`expire step ${s.step_no}`, DB_STEP, () => expireStep(tenant, requestId, s.step_no));
        return stop("expired", `Expired: no ${s.approver_role} decided within ${hours * 2} hours. Raise it again if it's still needed.`);
      }
      // Authority at run time: approver ABHI bhi isi role mein? Aur requester khud nahi?
      const valid = await step.do(`re-check approver for step ${s.step_no}`, DB_STEP, async () => {
        const approver = await recheckEnvelope(this.env.AUTH_DB, { orgId: envelope.orgId, userId: decision.approverId, requestId: envelope.requestId });
        return { role: approver?.role ?? null, self: decision.approverId === envelope.userId };
      });
      if (valid.role !== s.approver_role || valid.self) {
        return stop("refused", `Refused at step ${s.step_no}: the approver is ${valid.self ? "the requester" : `no longer a ${s.approver_role}`} in the company.`);
      }
      if (decision.decision === "rejected") return stop("rejected", `Rejected by the ${s.approver_role} at step ${s.step_no}.`);
    }

    const order = await step.do("check budget and place order", DB_STEP, () => placeOrder(tenant, requestId));
    if (!order.ok) return { status: "refused", reason: order.reason };
    await step.do("emit po.approved", DB_STEP, async () => {
      const ctx = await recheckEnvelope(this.env.AUTH_DB, envelope);
      if (ctx) {
        await emit(this.env.EVENTS, ctx, {
          eventId: `po.approved:${order.poNo}`,
          name: "po.approved",
          timestamp: new Date().toISOString(),
          data: { poNo: order.poNo, requestNo: state.request?.request_no ?? "", vendor: order.vendor, total: order.total, eta: order.eta },
        });
      }
    });

    // Delivery ka intezar. Har hafte: abhi tak nahi aaya aur ETA guzar gaya = shipment.delayed (reminder).
    for (let week = 1; week <= DELIVERY_WEEKS; week++) {
      try {
        await step.waitForEvent(`wait for delivery (week ${week})`, { type: DELIVERED_EVENT, timeout: "7 days" });
        return { status: "delivered" };
      } catch {
        await step.do(`delivery check week ${week}`, DB_STEP, async () => {
          const s = await shipmentDetail(tenant, order.poNo);
          const ctx = await recheckEnvelope(this.env.AUTH_DB, envelope);
          if (s && ctx && s.status !== "delivered" && s.daysLate > 0) {
            await emit(this.env.EVENTS, ctx, {
              eventId: `shipment.delayed:${order.poNo}:week-${week}`,
              name: "shipment.delayed",
              timestamp: new Date().toISOString(),
              data: { poNo: order.poNo, vendor: s.vendor, eta: s.eta, daysLate: s.daysLate, status: s.status },
            });
          }
        });
      }
    }
    return { status: "ordered", reason: `No delivery confirmed within ${DELIVERY_WEEKS} weeks; follow up with the vendor.` };
  }
}
