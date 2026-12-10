// OAuth scopes for /mcp (step 16): what the CLIENT may do for the user.
//
// Scopes and roles answer different questions, and every tool needs both:
//   - a scope is what the user let this client do when they connected
//     (stockroom:read to look, stockroom:write to change things). It is in
//     the signed token, so it is checked before the request reaches a tool;
//   - a role is what the PERSON may do in their company (admin or member).
//     It is read from the database on every request (src/tenant.ts), never
//     from the token, so a demotion takes effect on the next call.
// A member's token with stockroom:write still can't remove anyone: the tool
// checks the role. An admin's read-only token can't either: the scope stops it.

export const READ_SCOPE = "stockroom:read";
export const WRITE_SCOPE = "stockroom:write";

/** The scopes this server's tokens can carry (src/auth.ts). */
export const OAUTH_SCOPES = ["openid", "profile", "email", "offline_access", READ_SCOPE, WRITE_SCOPE];

/** What a client is told to ask for when it connects (the 401 challenge). */
export const CHALLENGE_SCOPES = [READ_SCOPE, WRITE_SCOPE] as const;

/**
 * Every tool that can change something (readOnlyHint: false) and so needs
 * stockroom:write. Listed here, not read from the tools, because the check
 * runs in the auth guard, before any tool is registered. A test
 * (test/scopes.test.ts) fails if a write tool is missing from this list, or a
 * read tool is on it, so the two can't drift apart.
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "update_company_settings",
  "create_order",
  "add_to_draft",
  "clear_draft",
  "submit_draft",
  "bulk_import_orders",
  "invite_member",
  "remove_member",
  "update_company_playbook",
  "add_policy_document",
  "start_sales_report",
  "approve_report",
  "generate_sales_report",
  // Step 20: starts a paid checkout for the company (a read-only token must not).
  "upgrade_plan",
]);

/** The scope a JSON-RPC request needs beyond stockroom:read, if any. */
export function extraScopeFor(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
  if (method === "tools/call" && typeof params?.name === "string" && WRITE_TOOLS.has(params.name)) return WRITE_SCOPE;
  // Webhook subscriptions make the server send data out: a write.
  if (method === "events/subscribe" || method === "events/unsubscribe") return WRITE_SCOPE;
  // Answering or cancelling a task changes a report.
  if (method === "tasks/update" || method === "tasks/cancel") return WRITE_SCOPE;
  return null;
}
