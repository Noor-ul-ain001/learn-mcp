import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { callerFrom, roleSchema } from "../caller";
import { logToolFailure, toolError } from "../tool-errors";

// The most members one call returns. A small distributor's team fits well
// within it; the reply says so when there are more.
const MAX_MEMBERS = 100;

const memberSchema = z.object({
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's sign-in email."),
  role: roleSchema.describe("admin can manage the company; member can use the tools."),
  joinedAt: z.string().describe("When they joined the company, as an ISO 8601 timestamp in UTC."),
});

const outputSchema = z.object({
  members: z.array(memberSchema).describe("The company's members, earliest to join first."),
  truncated: z.boolean().describe(`True when the company has more than ${MAX_MEMBERS} members and only the first ${MAX_MEMBERS} are shown.`),
});
type Output = z.infer<typeof outputSchema>;

export function registerListCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your current company with their name, email, role (admin or member) and join date. " +
        "Admins only: for a member this returns a permission error, so don't retry it.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (_args, ctx) => {
      // The company and role come from the verified caller: the role was read
      // from the database for this very request, so a demoted admin is
      // refused at once.
      const caller = callerFrom(ctx);
      if (caller.role !== "admin") {
        return toolError(
          "Forbidden (403): only an admin of this company can list its members, and your role is member. " +
            "Ask one of your company's admins if you need the member list.",
        );
      }

      let rows: Array<{ name: string; email: string; role: string; createdAt: string | number }>;
      try {
        const result = await env.AUTH_DB.prepare(
          `SELECT u."name", u."email", m."role", m."createdAt"
             FROM "member" m JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?
            ORDER BY m."createdAt"
            LIMIT ?`,
        )
          .bind(caller.orgId, MAX_MEMBERS + 1)
          .all<{ name: string; email: string; role: string; createdAt: string | number }>();
        rows = result.results;
      } catch (error) {
        logToolFailure("list_company_members", error);
        return toolError("The member list could not be read just now. Try list_company_members again in a moment.");
      }

      const output: Output = {
        members: rows.slice(0, MAX_MEMBERS).map((row) => ({
          name: row.name,
          email: row.email,
          // Better Auth can store several roles ("a,b"); owner counts as admin.
          role: /\b(admin|owner)\b/.test(row.role) ? "admin" : "member",
          joinedAt: new Date(row.createdAt).toISOString(),
        })),
        truncated: rows.length > MAX_MEMBERS,
      };
      const lines = output.members.map((m) => `- ${m.name} <${m.email}>: ${m.role}, joined ${m.joinedAt}`);
      const more = output.truncated ? `\nOnly the first ${MAX_MEMBERS} members are shown.` : "";
      return {
        content: [{ type: "text", text: `${output.members.length} member(s):\n${lines.join("\n")}${more}` }],
        structuredContent: output,
      };
    },
  );
}
