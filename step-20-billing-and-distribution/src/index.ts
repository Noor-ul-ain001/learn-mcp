import { createMcpHandler } from "agents/mcp/server";
import { ACCEPT_INVITATION_PAGE, auth, CONSENT_PAGE, SELECT_COMPANY_PAGE, SIGN_IN_PAGE } from "./auth";
import { isPublicAuthPath, publicPreflight, withPublicCors } from "./cors";
import { createMcpGuard } from "./mcp-auth";
import { acceptInvitationPage, consentPage, selectCompanyPage, signInPage } from "./pages";
import { handleEventDeadLetters, handleEventsBatch, sweepOutboxes } from "./events/consumer";
import { handleDeadLetters, handleImportBatch } from "./imports/consumer";
import { createServer } from "./server";
import { handleStripeWebhook } from "./billing/webhook";
import { billingDonePage, plansPage, privacyPage, termsPage } from "./billing/pages";

// Durable Object classes must be exported from the Worker's main module.
export { UserState } from "./state/user-state";
// Workflow classes too (step 13).
export { SalesReportWorkflow } from "./reports/workflow";
// Step 20: each company's monthly usage and plan copy.
export { CompanyUsage } from "./state/company-usage";

const MCP_ROUTE = "/mcp";

// Created once, when the isolate starts. The handler holds no request data:
// it only knows the route and the factory, and calls createServer() afresh
// for every request it serves.
const mcpHandler = createMcpHandler(() => createServer(), { route: MCP_ROUTE });

// Checks the access token, then resolves the tenant context (company, user,
// current role, tier) and hands the request to mcpHandler with it attached
// (src/mcp-auth.ts, src/tenant.ts).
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
      if (pathname === ACCEPT_INVITATION_PAGE) return acceptInvitationPage(request);
    }

    // Step 20: Stripe's webhook (signed, no user), and two public pages: the
    // plans, and where Stripe Checkout sends the browser back to.
    if (pathname === "/billing/webhook") return handleStripeWebhook(request, env);
    if (request.method === "GET" && pathname === "/billing/plans") return plansPage();
    if (request.method === "GET" && pathname === "/billing/done") return billingDonePage(request);
    if (request.method === "GET" && pathname === "/privacy") return privacyPage();
    if (request.method === "GET" && pathname === "/terms") return termsPage();

    // Every /mcp request needs a valid token. CORS preflight (OPTIONS) carries
    // no token by design, so it goes straight to the handler, which answers it.
    if (pathname === MCP_ROUTE) {
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      // withPublicCors lets a browser client read the 401 challenge too.
      return withPublicCors(await guardMcp(request, env));
    }

    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },

  // Step 12: the queue consumers, in the same Worker as /mcp. Which queue a
  // batch came from decides the handler; the names come from wrangler.jsonc.
  async queue(batch, env): Promise<void> {
    // Step 15: the events queue and its dead-letter queue.
    if (batch.queue.endsWith("-events-dlq")) return handleEventDeadLetters(batch);
    if (batch.queue.endsWith("-events")) return handleEventsBatch(batch, env);
    if (batch.queue.endsWith("-dlq")) return handleDeadLetters(batch, env);
    return handleImportBatch(batch, env);
  },

  // Step 15: the outbox sweeper (a Cron Trigger), so an event whose queue
  // send failed after its order committed is still delivered.
  async scheduled(_controller, env): Promise<void> {
    await sweepOutboxes(env);
  },
} satisfies ExportedHandler<Env>;
