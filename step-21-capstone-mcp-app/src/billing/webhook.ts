import { findBillingCompany } from "../db";
import { logError, logInfo } from "../observability/log";
import { companyUsageFor } from "../state/user-state-client";
import { companyPlacement, type TenantContext } from "../tenant";
import { applyStripeEvent } from "./store";
import { BillingNotConfigured, parseStripeEvent, verifyStripeSignature } from "./stripe";

// POST /billing/webhook: Stripe tells the server a payment succeeded,
// or a subscription changed or ended. The ONLY way a company's plan changes.
//
// The order of checks, and why:
// 1. The signature, over the raw body, before anything in it is believed.
// 2. Test mode only: a live event is refused.
// 3. The company comes from OUR record of the Checkout session (or of the
//    subscription it created), found by one narrow lookup (src/db.ts,
//    findBillingCompany). Never from metadata or client_reference_id, which
//    the person paying could influence.
// 4. The company's placement is re-read from the sign-in database, and must
//    match the database that holds the record.
// 5. The change is applied through withTenant (row-level security on), once
//    per event id, and only if the event is newer than the last one applied.
// 6. The company's usage object gets the new plan straight away.
//
// The answer to Stripe: 2xx when the event was handled or deliberately
// ignored (so Stripe stops retrying), 400 for a bad signature or body, 5xx
// when we couldn't process it (so Stripe retries later).

const MAX_BODY_BYTES = 256 * 1024;

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "POST only" });
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return json(413, { error: "too large" });
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return json(413, { error: "too large" });

  try {
    if (!(await verifyStripeSignature(body, request.headers.get("stripe-signature")))) {
      logInfo("stripe_webhook_refused", { reason: "bad_signature" });
      return json(400, { error: "invalid signature" });
    }
  } catch (error) {
    if (error instanceof BillingNotConfigured) return json(503, { error: "billing is not configured on this server" });
    throw error;
  }

  const parsed = parseStripeEvent(body);
  if (parsed.kind === "invalid") {
    logInfo("stripe_webhook_refused", { reason: parsed.reason });
    return json(400, { error: parsed.reason });
  }
  if (parsed.kind === "other") return json(200, { received: true, ignored: parsed.type });
  const event = parsed.event;

  try {
    const found =
      event.type === "checkout.session.completed"
        ? await findBillingCompany("checkout_session", event.sessionId)
        : await findBillingCompany("subscription", event.subscriptionId);
    if (!found) {
      logInfo("stripe_webhook_ignored", { eventId: event.id, type: event.type, reason: "unknown_stripe_id" });
      return json(200, { received: true, ignored: "no company recorded for this Stripe id" });
    }
    const placement = await companyPlacement(env.AUTH_DB, found.orgId);
    if (!placement) {
      logInfo("stripe_webhook_ignored", { eventId: event.id, org: found.orgId, reason: "company_gone" });
      return json(200, { received: true, ignored: "company no longer exists" });
    }
    if (placement.database !== found.database) {
      logError("stripe_webhook_refused", { eventId: event.id, org: found.orgId, reason: "database_mismatch" });
      return json(409, { error: "billing record is not in this company's database" });
    }

    // A service identity: no person is behind a webhook, and the audit trail says so.
    const caller: TenantContext = { orgId: found.orgId, userId: "service:stripe-webhook", role: "member", ...placement, requestId: crypto.randomUUID() };
    const outcome = await applyStripeEvent(caller, event);
    logInfo("stripe_webhook", { org: found.orgId, eventId: event.id, type: event.type, result: outcome.result });
    if (outcome.result === "applied") {
      // Best effort: if this fails, the usage object reloads the plan from
      // Neon within PLAN_TTL_MS anyway.
      await companyUsageFor(env, found.orgId)
        .setPlan(outcome.plan)
        .catch((error: unknown) => logError("stripe_webhook_usage_update_failed", { org: found.orgId, error: error instanceof Error ? error.name : "Error" }));
    }
    return json(200, { received: true, result: outcome.result });
  } catch (error) {
    logError("stripe_webhook_failed", { eventId: event.id, type: event.type, error: error instanceof Error ? error.name : "Error" });
    return json(500, { error: "could not process the event; Stripe will retry" });
  }
}
