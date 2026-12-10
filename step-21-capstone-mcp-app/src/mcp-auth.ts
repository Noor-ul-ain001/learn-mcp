import { requireMcpAuth } from "@better-auth/mcp";
import { createInsufficientScopeError } from "@better-auth/core/oauth2";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { CHALLENGE_SCOPES, extraScopeFor, READ_SCOPE } from "./security/scopes";
import { auth, mcpResourceUrl, type AuthEnv } from "./auth";
import { currentMembership, DEDICATED_BINDING, type TenantContext } from "./tenant";

/** A JSON-RPC error for a request that is authenticated but not allowed. */
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status: 403 });
}

type Serve = (request: Request, authInfo: AuthInfo) => Promise<Response>;

/**
 * Reads the JSON-RPC body (from a clone, so the MCP handler can still read
 * it) and returns the extra scope it needs, if any. A body that isn't JSON
 * needs nothing extra here: the MCP handler rejects it anyway.
 */
async function scopeNeededBy(request: Request): Promise<string | null> {
  if (request.method !== "POST") return null;
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    const scope = extraScopeFor(message);
    if (scope) return scope;
  }
  return null;
}

/**
 * Guards /mcp. Every request must carry a valid access token:
 *
 * 1. requireMcpAuth checks the signature against our JWKS, the issuer, the
 *    audience (this server's /mcp URL, so a token for another server fails)
 *    and the expiry. Without a valid token it answers 401 with
 *    WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource",
 *    which is how a client discovers where to sign in.
 * 2. The company comes from the token's org_id, chosen when the user
 *    connected; a token speaks for one company for its whole life. The role
 *    and the tier do not come from the token: one query reads the user's
 *    membership and the company's tier on every request (src/tenant.ts), so
 *    removing or demoting someone takes effect on their next call, not when
 *    their token expires.
 * 3. The tenant context { orgId, userId, role, tier, database, requestId }
 *    travels to every handler as authInfo.extra.tenant (read it with
 *    tenantFrom(ctx)).
 *
 * Returns a function to call per request. The guard is built once per env
 * (once per isolate), because requireMcpAuth caches the signing keys it
 * verifies with; it holds no request data.
 */
export function createMcpGuard(serve: Serve): (request: Request, env: AuthEnv) => Promise<Response> {
  let cached: { env: AuthEnv; guarded: (request: Request) => Promise<Response> } | undefined;

  return (request, env) => {
    if (cached?.env !== env) {
      const guarded = requireMcpAuth(
        auth(env),
        async (req, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
          if (!userId || !orgId) {
            return forbidden("This token has no company. Disconnect and connect again to choose one.");
          }
          // Step 16: a tool that changes something needs stockroom:write on
          // top of stockroom:read (enforced by requireMcpAuth below). Thrown as
          // Better Auth's insufficient_scope error, which requireMcpAuth turns
          // into a 403 with a WWW-Authenticate challenge naming the scope, so
          // a client can ask the user for it (step-up) and retry.
          const granted = new Set(typeof claims.scope === "string" ? claims.scope.split(" ") : []);
          const needed = await scopeNeededBy(req);
          if (needed && !granted.has(needed)) {
            throw createInsufficientScopeError([...CHALLENGE_SCOPES], `This action needs the ${needed} permission. Reconnect and allow changes.`);
          }
          const membership = await currentMembership(env.AUTH_DB, userId, orgId);
          if (!membership) {
            return forbidden("You are not a member of this company any more. Disconnect and connect again.");
          }
          // A dedicated company whose binding name is malformed is a broken
          // setup, not a reason to use the shared database: refuse the call.
          if (membership.tier === "dedicated" && !DEDICATED_BINDING.test(membership.database ?? "")) {
            console.error(JSON.stringify({ event: "tenant_misconfigured", org: orgId }));
            return Response.json(
              { jsonrpc: "2.0", error: { code: -32000, message: "This company's database is not set up yet. Ask Stockroom support." }, id: null },
              { status: 503 },
            );
          }
          const tenant: TenantContext = { userId, orgId, ...membership, requestId: crypto.randomUUID() };
          const token = req.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "";
          return serve(req, {
            token,
            clientId: typeof claims.azp === "string" ? claims.azp : String(claims.client_id ?? ""),
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
            ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
            resource: new URL(mcpResourceUrl(env)),
            extra: { tenant },
          });
        },
        {
          // Must equal mcp({ resource }), or every token fails the audience check.
          resource: mcpResourceUrl(env),
          // Every /mcp request needs at least stockroom:read. A token issued
          // before step 16 (or for openid only) gets a 403 insufficient_scope.
          requiredScopes: [READ_SCOPE],
          // What a connecting client is told to ask for: read and write.
          challengeScopes: CHALLENGE_SCOPES,
        },
      );
      cached = { env, guarded };
    }
    return cached.guarded(request);
  };
}
