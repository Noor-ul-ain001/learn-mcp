import { env } from "cloudflare:workers";
import { forTenant, toNumber, withTenant, type TenantQuery } from "../db";
import type { TenantContext, WithAuth } from "../tenant";
import { featureSchema, planIdSchema, type CompanyPlan, type Feature, type PlanId } from "./plans";
import type { BillingEvent } from "./stripe";

// Every read and write of billing data in Neon (db/migrations/0004), each in
// one withTenant()/forTenant() transaction for one company, so row-level
// security applies to billing exactly as it does to orders.

/** The plan a company with no billing row is on: free in production (wrangler.jsonc). */
export function defaultPlanId(): PlanId {
  const parsed = planIdSchema.safeParse(env.DEFAULT_PLAN);
  return parsed.success ? parsed.data : "free";
}

interface PlanRow extends Record<string, unknown> {
  plan_id: string;
  name: string;
  monthly_units: number;
  price_usd_cents: number;
  features: string[];
}

/** The company's plan in effect, read inside an open transaction. */
async function effectivePlan(query: TenantQuery, orgId: string): Promise<CompanyPlan> {
  const [row] = await query<{ plan_id: string; status: CompanyPlan["status"] }>("select plan_id, status from company_plan where org_id = $1", [orgId]);
  // A cancelled subscription leaves the company on free; past_due keeps the
  // plan while Stripe retries the card.
  const planId = !row ? defaultPlanId() : row.status === "canceled" ? "free" : planIdSchema.parse(row.plan_id);
  const [plan] = await query<PlanRow>("select plan_id, name, monthly_units, price_usd_cents, features from billing_plan where plan_id = $1", [planId]);
  if (!plan) throw new Error(`billing_plan has no row for ${planId}: run the migrations.`);
  return {
    planId,
    name: plan.name,
    monthlyUnits: toNumber(plan.monthly_units),
    priceUsdCents: toNumber(plan.price_usd_cents),
    features: plan.features.filter((f): f is Feature => featureSchema.safeParse(f).success),
    status: row ? row.status : "active",
    isDefault: !row,
  };
}

/** The caller's plan, from Neon. */
export function loadPlan(caller: TenantContext): Promise<CompanyPlan> {
  return withTenant(caller, (query, c) => effectivePlan(query, c.orgId));
}

/**
 * Run-time check for background work (steps 12 to 14): does the company's
 * plan, as it is NOW, still include this feature? A cancellation or a
 * downgrade while a report or import waits in a queue stops the work here.
 */
export async function planAllows(caller: TenantContext, feature: Feature): Promise<boolean> {
  return (await loadPlan(caller)).features.includes(feature);
}

/** Every plan, cheapest first, for get_my_plan and the plans page. */
export async function listPlans(ctx: WithAuth): Promise<Array<Omit<CompanyPlan, "status" | "isDefault">>> {
  return forTenant(ctx, async (query) => {
    const rows = await query<PlanRow>("select plan_id, name, monthly_units, price_usd_cents, features from billing_plan order by price_usd_cents", []);
    return rows.map((p) => ({
      planId: planIdSchema.parse(p.plan_id),
      name: p.name,
      monthlyUnits: toNumber(p.monthly_units),
      priceUsdCents: toNumber(p.price_usd_cents),
      features: p.features.filter((f): f is Feature => featureSchema.safeParse(f).success),
    }));
  });
}

/** The Stripe lookup key of a paid plan, and the company's Stripe customer if it has one. */
export async function checkoutDetails(ctx: WithAuth, planId: PlanId): Promise<{ lookupKey: string | null; customerId: string | null; current: CompanyPlan }> {
  return forTenant(ctx, async (query, caller) => {
    const [plan] = await query<{ stripe_lookup_key: string | null }>("select stripe_lookup_key from billing_plan where plan_id = $1", [planId]);
    const [company] = await query<{ stripe_customer_id: string | null }>("select stripe_customer_id from company_plan where org_id = $1", [caller.orgId]);
    return { lookupKey: plan?.stripe_lookup_key ?? null, customerId: company?.stripe_customer_id ?? null, current: await effectivePlan(query, caller.orgId) };
  });
}

/**
 * Records a Checkout session the server just created, against the caller's
 * company. This record, not anything in the session's metadata, is how the
 * webhook later knows which company paid.
 */
export async function recordCheckoutSession(ctx: WithAuth, sessionId: string, planId: PlanId): Promise<void> {
  await forTenant(
    ctx,
    async (query, caller) => {
      await query("insert into checkout_session (org_id, session_id, plan_id, created_by) values ($1, $2, $3, $4)", [caller.orgId, sessionId, planId, caller.userId]);
      await query("insert into billing_lookup (kind, stripe_id, org_id) values ('checkout_session', $1, $2) on conflict do nothing", [sessionId, caller.orgId]);
    },
    { write: true },
  );
}

export type ApplyResult = { result: "applied"; plan: CompanyPlan } | { result: "duplicate" | "stale" | "ignored"; reason: string };

const STATUS: Record<string, CompanyPlan["status"]> = {
  active: "active",
  trialing: "active",
  past_due: "past_due",
  unpaid: "past_due",
  canceled: "canceled",
  incomplete_expired: "canceled",
};

/**
 * Applies one verified Stripe event to one company, in one transaction:
 *
 * 1. Once only: the event id goes into stripe_event first. A repeated
 *    delivery finds it there and changes nothing.
 * 2. In order: an event older than the last one applied to this company's
 *    plan is recorded as stale and changes nothing, so a late "updated"
 *    can't undo a newer "deleted".
 * 3. The plan comes from OUR records (the Checkout session we stored) or
 *    from Stripe's price lookup key, never from metadata a client could set.
 */
export async function applyStripeEvent(caller: TenantContext, event: BillingEvent): Promise<ApplyResult> {
  return withTenant(
    caller,
    async (query, c): Promise<ApplyResult> => {
      const fresh = await query<{ event_id: string }>(
        "insert into stripe_event (event_id, org_id, type, created, outcome) values ($1, $2, $3, $4, 'applied') on conflict (event_id) do nothing returning event_id",
        [event.id, c.orgId, event.type, event.created],
      );
      if (fresh.length === 0) return { result: "duplicate", reason: "event already processed" };
      const mark = (outcome: "stale" | "ignored") => query("update stripe_event set outcome = $3 where org_id = $1 and event_id = $2", [c.orgId, event.id, outcome]);

      const [current] = await query<{ plan_id: string; last_event_at: string; stripe_subscription_id: string | null }>(
        "select plan_id, last_event_at, stripe_subscription_id from company_plan where org_id = $1 for update",
        [c.orgId],
      );
      if (current && event.created < toNumber(current.last_event_at)) {
        await mark("stale");
        return { result: "stale", reason: "an older event than the last one applied" };
      }

      if (event.type === "checkout.session.completed") {
        const [session] = await query<{ plan_id: string }>("select plan_id from checkout_session where org_id = $1 and session_id = $2", [c.orgId, event.sessionId]);
        if (!session) {
          await mark("ignored");
          return { result: "ignored", reason: "no checkout session recorded for this company" };
        }
        await query(
          `insert into company_plan (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_at, updated_at)
           values ($1, $2, 'active', $3, $4, $5, now())
           on conflict (org_id) do update set plan_id = excluded.plan_id, status = 'active',
             stripe_customer_id = coalesce(excluded.stripe_customer_id, company_plan.stripe_customer_id),
             stripe_subscription_id = coalesce(excluded.stripe_subscription_id, company_plan.stripe_subscription_id),
             last_event_at = excluded.last_event_at, updated_at = now()`,
          [c.orgId, session.plan_id, event.customerId, event.subscriptionId, event.created],
        );
        await query("update checkout_session set completed_at = now() where org_id = $1 and session_id = $2", [c.orgId, event.sessionId]);
        if (event.subscriptionId) {
          await query("insert into billing_lookup (kind, stripe_id, org_id) values ('subscription', $1, $2) on conflict do nothing", [event.subscriptionId, c.orgId]);
        }
      } else {
        // Subscription events: only for the subscription this company has.
        if (!current || current.stripe_subscription_id !== event.subscriptionId) {
          await mark("ignored");
          return { result: "ignored", reason: "not this company's current subscription" };
        }
        if (event.type === "customer.subscription.deleted") {
          await query("update company_plan set plan_id = 'free', status = 'canceled', last_event_at = $2, updated_at = now() where org_id = $1", [c.orgId, event.created]);
        } else {
          const [byKey] = event.lookupKey
            ? await query<{ plan_id: string }>("select plan_id from billing_plan where stripe_lookup_key = $1", [event.lookupKey])
            : [];
          const status = STATUS[event.status] ?? "past_due";
          const planId = status === "canceled" ? "free" : (byKey?.plan_id ?? current.plan_id);
          await query(
            `update company_plan set plan_id = $2, status = $3, current_period_end = $4, last_event_at = $5, updated_at = now() where org_id = $1`,
            [c.orgId, planId, status, event.periodEnd ? new Date(event.periodEnd * 1000).toISOString() : null, event.created],
          );
        }
      }
      return { result: "applied", plan: await effectivePlan(query, c.orgId) };
    },
    { write: true },
  );
}
