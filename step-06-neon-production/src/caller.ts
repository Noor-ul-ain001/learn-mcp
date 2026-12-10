import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// Who is calling a tool. Built once per request by src/mcp-auth.ts and read by
// tool handlers with callerFrom(ctx). Tools never take a user or company ID as
// an argument: the only source is the verified token plus the database.
export const roleSchema = z.enum(["admin", "member"]);
export type Role = z.infer<typeof roleSchema>;

export const callerSchema = z.object({
  /** The signed-in user (the token's sub). */
  userId: z.string().min(1),
  /** The company chosen when the user connected (the token's org_id). */
  orgId: z.string().min(1),
  /** The user's role in that company, read from the database on this request. */
  role: roleSchema,
});
export type Caller = z.infer<typeof callerSchema>;

/** The part of a handler's context that carries the verified token. */
export type WithAuth = { http?: { authInfo?: AuthInfo } };

/**
 * The caller of the current request. Throws if /mcp was reached without the
 * auth wrapper, which would be a server bug, never a user error.
 */
export function callerFrom(ctx: WithAuth): Caller {
  const parsed = callerSchema.safeParse(ctx.http?.authInfo?.extra?.caller);
  if (!parsed.success) throw new Error("No verified caller on this request: /mcp must be wrapped by protectMcp().");
  return parsed.data;
}
