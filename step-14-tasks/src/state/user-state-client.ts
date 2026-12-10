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
