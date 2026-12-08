import { createMcpHandler } from "agents/mcp/server";
import { auth, CONSENT_PAGE, SELECT_COMPANY_PAGE, SIGN_IN_PAGE } from "./auth";
import { isPublicAuthPath, publicPreflight, withPublicCors } from "./cors";
import { createMcpGuard } from "./mcp-auth";
import { consentPage, selectCompanyPage, signInPage } from "./pages";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

// Created once, when the isolate starts. The handler holds no request data:
// it only knows the route and the factory, and calls createServer() afresh
// for every request it serves.
//
// The handler also owns the change-event bus behind subscriptions/listen, and
// mcpHandler.notify publishes on it. The factory only runs when a request
// arrives, after mcpHandler exists, so passing mcpHandler.notify in is safe.
// The bus lives in this isolate's memory and holds only open listen streams,
// never notes: a create on another isolate does not reach a stream held here.
const mcpHandler = createMcpHandler(() => createServer(mcpHandler.notify), { route: MCP_ROUTE });

// Checks the access token and the caller's current role, then hands the
// request to mcpHandler with the verified caller attached (src/mcp-auth.ts).
const guardMcp = createMcpGuard((request, authInfo) => mcpHandler.fetch(request, { authInfo }));

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Better Auth: sign-in, OAuth endpoints (/api/auth/oauth2/*), JWKS, and
    // the discovery documents clients read first:
    //   /.well-known/oauth-protected-resource          (which server protects /mcp)
    //   /.well-known/oauth-authorization-server/api/auth (that server's endpoints)
    //
    // The public ones (discovery, keys, token, registration) also answer
    // browser clients on other origins; see src/cors.ts.
    if (isPublicAuthPath(pathname)) {
      if (request.method === "OPTIONS") return publicPreflight();
      return withPublicCors(await auth(env).handler(request));
    }
    if (pathname.startsWith("/api/auth/")) {
      return auth(env).handler(request);
    }

    // The pages the OAuth flow redirects a browser to.
    if (request.method === "GET") {
      if (pathname === SIGN_IN_PAGE) return signInPage();
      if (pathname === SELECT_COMPANY_PAGE) return selectCompanyPage(request, auth(env));
      if (pathname === CONSENT_PAGE) return consentPage(request, auth(env));
    }

    // Every /mcp request needs a valid token. CORS preflight (OPTIONS) carries
    // no token by design, so it goes straight to the handler, which answers it.
    if (pathname === MCP_ROUTE) {
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      // withPublicCors lets a browser client read the 401 challenge too.
      return withPublicCors(await guardMcp(request, env));
    }

    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
