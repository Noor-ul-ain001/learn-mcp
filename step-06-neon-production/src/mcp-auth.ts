import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { auth, mcpResourceUrl, type AuthEnv } from "./auth";
import type { Caller, Role } from "./caller";

/**
 * The membership row's role, mapped to the two roles this server uses.
 * Better Auth stores several roles as "a,b"; owner counts as admin. Null
 * means the user is not (or no longer) a member of the company.
 */
async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  const roles = row.role.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/** A JSON-RPC error for a request that is authenticated but not allowed. */
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status: 403 });
}

type Serve = (request: Request, authInfo: AuthInfo) => Promise<Response>;

/**
 * Guards /mcp. Every request must carry a valid access token:
 *
 * 1. requireMcpAuth checks the signature against our JWKS, the issuer, the
 *    audience (this server's /mcp URL, so a token for another server fails)
 *    and the expiry. Without a valid token it answers 401 with
 *    WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource",
 *    which is how a client discovers where to sign in.
 * 2. The company comes from the token's org_id, chosen when the user
 *    connected. The role does not come from the token: it is read from the
 *    membership table on every request, so removing or demoting someone
 *    takes effect on their next call, not when their token expires.
 * 3. The result travels to tool handlers as authInfo.extra.caller (read it
 *    with callerFrom(ctx)).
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
          const role = await currentRole(env.AUTH_DB, userId, orgId);
          if (!role) {
            return forbidden("You are not a member of this company any more. Disconnect and connect again.");
          }
          const caller: Caller = { userId, orgId, role };
          const token = req.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "";
          return serve(req, {
            token,
            clientId: typeof claims.azp === "string" ? claims.azp : String(claims.client_id ?? ""),
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
            ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
            resource: new URL(mcpResourceUrl(env)),
            extra: { caller },
          });
        },
        // Must equal mcp({ resource }), or every token fails the audience check.
        { resource: mcpResourceUrl(env) },
      );
      cached = { env, guarded };
    }
    return cached.guarded(request);
  };
}
