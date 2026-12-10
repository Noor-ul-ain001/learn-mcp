import { env } from "cloudflare:workers";
import { tenantFrom, tenantObjectName, type WithAuth } from "../tenant";

// The only way tools reach a UserState object. The name comes from the
// VERIFIED tenant context (the token's company and user, resolved by the /mcp
// guard), through the tenant helper: "org:<orgId>:user:<userId>". Never from
// tool input, so a model can't open someone else's draft by naming it, and the
// same person in two companies gets two separate objects (two drafts, two limits).

/** The caller's own UserState object. */
export function userState(ctx: WithAuth) {
  const name = tenantObjectName(tenantFrom(ctx), "user");
  return env.USER_STATE.getByName(name);
}

/**
 * A user's UserState object for background work (step 15's event delivery),
 * named from a verified company and user id, never from tool input.
 */
export function userStateFor(env: Env, tenant: { orgId: string; userId: string }) {
  return env.USER_STATE.getByName(tenantObjectName(tenant, "user"));
}

/**
 * Step 20: the company's CompanyUsage object (its monthly units and a copy of
 * its plan), named "org:<orgId>:company". Company-wide, so every member's
 * calls count against the same company limit, and never against another
 * company's. `orgId` comes from the verified token, or, for the Stripe
 * webhook, from the company the server itself recorded for that Checkout
 * session or subscription.
 */
export function companyUsageFor(env: Env, orgId: string) {
  return env.COMPANY_USAGE.getByName(tenantObjectName({ orgId, userId: "-" }, "company"));
}
