import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { tenantContextSchema, type WithAuth } from "../tenant";
import { logToolFailure, toolError } from "../tool-errors";
import { userState } from "./user-state-client";

// The per-user write rate limit (Stockroom's ask: one customer's script once
// hammered the write tools). Every tool that is not read-only asks the
// caller's UserState object for one write before it does anything.
//
// It is applied in ONE place, here, by wrapping server.registerTool before any
// tool is registered, so a write tool added later can't forget it: if its
// annotations say readOnlyHint: false, it is limited.

/** Writes per user per minute, from wrangler.jsonc (WRITE_LIMIT_PER_MINUTE). */
export function writeLimit(): number {
  const n = Number(env.WRITE_LIMIT_PER_MINUTE);
  return Number.isInteger(n) && n > 0 ? n : 20;
}

export const WRITE_WINDOW_MS = 60_000;

/** The refusal the model sees: what happened, when to try again, and not to retry sooner. */
export function rateLimited(retryAfterSeconds: number, limit: number) {
  const at = new Date(Date.now() + retryAfterSeconds * 1000).toISOString().slice(11, 19);
  return toolError(
    `Rate limit reached: each user may make at most ${limit} changes a minute, and you have used them all. ` +
      `Nothing was changed. Try again in ${retryAfterSeconds} second(s) (after ${at} UTC); retrying sooner will be refused again. ` +
      "Tell the user, and don't loop on this call.",
  );
}

/** Asks the caller's object for one write. Returns a refusal to send back, or null to go on. */
export async function checkWriteLimit(ctx: WithAuth, tool: string) {
  try {
    const decision = await userState(ctx).takeWrite(writeLimit(), WRITE_WINDOW_MS);
    return decision.allowed ? null : rateLimited(decision.retryAfterSeconds, decision.limit);
  } catch (error) {
    // If the limiter can't be reached, refuse the write rather than let it
    // through unlimited: a limit that fails open isn't a limit.
    logToolFailure(`${tool}:rate_limit`, error, ctx);
    return toolError("Changes are paused for a moment because the rate limiter could not be reached. Nothing was changed. Try again shortly.");
  }
}

type AnyHandler = (...args: unknown[]) => unknown;

/**
 * Makes every write tool registered on `server` from now on check the limit
 * first. Call it right after creating the server, before registering tools.
 */
export function limitWriteTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  // `any` because registerTool is overloaded and generic; the wrapper passes
  // every argument through untouched and only wraps the handler.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: AnyHandler) => {
    if (config.annotations?.readOnlyHint !== false) return register(name, config, handler);
    const limited: AnyHandler = async (...args) => {
      // The handler's context is its last argument (after the input, if any).
      const ctx = args.at(-1) as WithAuth;
      if (!tenantContextSchema.safeParse(ctx?.http?.authInfo?.extra?.tenant).success) return handler(...args);
      const refusal = await checkWriteLimit(ctx, name);
      return refusal ?? handler(...args);
    };
    return register(name, config, limited);
  };
}
