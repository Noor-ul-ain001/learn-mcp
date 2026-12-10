// CORS for the endpoints a browser-based MCP client (such as MCP Inspector
// running at http://localhost:6274) must call from another origin.
//
// Only endpoints that use no cookies get CORS, and always without
// credentials: "*" lets any page READ the response, but the browser never
// attaches our session cookie to such a request. The endpoints that do use
// the session cookie (sign-in, consent, choosing a company, the organization
// API) get no CORS headers, so they stay same-origin only.

/** Public OAuth endpoints: discovery, keys, token exchange and registration. */
const PUBLIC_AUTH_PATHS = new Set([
  "/api/auth/jwks",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
]);

export function isPublicAuthPath(pathname: string): boolean {
  return pathname.startsWith("/.well-known/") || PUBLIC_AUTH_PATHS.has(pathname);
}

/** The answer to a CORS preflight (OPTIONS) for a public auth endpoint. */
export function publicPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type, Authorization, MCP-Protocol-Version",
      "access-control-max-age": "86400",
    },
  });
}

/**
 * Adds "*" CORS to a response, and lets browser code read WWW-Authenticate:
 * a 401 from /mcp is how a client learns where to sign in.
 */
export function withPublicCors(response: Response): Response {
  const copy = new Response(response.body, response);
  if (!copy.headers.has("access-control-allow-origin")) copy.headers.set("access-control-allow-origin", "*");
  const exposed = new Set(
    (copy.headers.get("access-control-expose-headers") ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
  );
  exposed.add("WWW-Authenticate");
  copy.headers.set("access-control-expose-headers", [...exposed].join(", "));
  return copy;
}
