import { tenantContextSchema, type WithAuth } from "./tenant";

/**
 * Tool errors are returned as results with isError: true, never thrown.
 *
 * A thrown error reaches the model as an opaque failure it can't act on. A
 * returned error is text the model reads, so every message says what went
 * wrong and what to do next (which tool to call, or what to change).
 */
export function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * The standard refusal for a member calling an admin-only tool: a 403-style
 * message the model can relay, saying who can do it instead.
 */
export function adminOnly(what: string) {
  return toolError(
    `Forbidden (403): only a manager (a company admin) can ${what}, and your role is staff (member). ` +
      "Ask one of your company's managers to do it. Don't retry this call.",
  );
}

/**
 * Logs an unexpected failure (for example, the database being unreachable)
 * for the Workers logs. The first fields are the company and the request, so
 * one company's failures can be found (and handed to it) without anyone else's;
 * then the tool name, the error's class and Postgres's error code and
 * constraint name. Never the message, which can hold row values, and never
 * the caller's business data.
 */
export function logToolFailure(tool: string, error: unknown, ctx?: WithAuth): void {
  const tenant = tenantContextSchema.safeParse(ctx?.http?.authInfo?.extra?.tenant);
  const e = (error ?? {}) as { name?: unknown; code?: unknown; constraint?: unknown };
  console.error(
    JSON.stringify({
      org: tenant.success ? tenant.data.orgId : null,
      requestId: tenant.success ? tenant.data.requestId : null,
      event: "tool_failure",
      tool,
      error: typeof e.name === "string" ? e.name : "Error",
      code: typeof e.code === "string" ? e.code : null,
      constraint: typeof e.constraint === "string" ? e.constraint : null,
    }),
  );
}
