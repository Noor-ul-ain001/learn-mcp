import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth, ACCEPT_INVITATION_PAGE } from "../auth";
import { roleSchema, tenantFrom } from "../tenant";
import { adminOnly, logToolFailure, toolError } from "../tool-errors";
import { confirmationTokenSchema, requireConfirmation } from "../security/confirm";

// Members come and go (book lesson 18.14). Both tools are admin-only and
// work only in the current company (from the token).
//
// Why not call the organization plugin's own endpoints: they expect a
// signed-in browser session, and an MCP call carries an OAuth access token
// instead. So these tools check the caller's admin role themselves (read from
// the database on this request) and write through Better Auth's database
// adapter, the same layer the plugin writes through. The invitee then accepts
// on this server's /accept-invitation page, signed in, through the plugin's
// own accept endpoint, which checks the invitation's email matches theirs.

/** How long an invitation stays open: the organization plugin's default. */
const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

const emailSchema = z
  .email()
  .max(254)
  .transform((e) => e.toLowerCase())
  .describe("The person's email address, exactly as they sign in with it.");

async function adapter() {
  return (await auth(env).$context).adapter;
}

interface UserRow {
  id: string;
  email: string;
}
interface MemberRow {
  id: string;
  userId: string;
  organizationId: string;
  role: string;
}
interface InvitationRow {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date | string;
}

const isAdminRole = (role: string) => /\b(admin|owner)\b/.test(role);

// ---------------------------------------------------------------------------
// invite_member

const inviteOutput = z.object({
  email: z.string(),
  role: roleSchema,
  acceptUrl: z.string().describe("The link the invitee opens, signed in with the invited email, to join."),
  expiresAt: z.string().describe("ISO 8601, UTC."),
  reused: z.boolean().describe("True when an open invitation for this email already existed and was renewed."),
});

export function registerInviteMember(server: McpServer): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to the current company by email, as a member (default) or an admin. Returns a link for the admin to send them: " +
        "this server sends no email. The invitee opens it, signs in (or signs up) with that same email, and joins; the email must be verified first. " +
        "Inviting the same email again renews the open invitation instead of making a second one. Admins only.",
      inputSchema: z.object({
        email: emailSchema,
        role: roleSchema.default("member").describe("member (default) can use the tools; admin can also manage settings and members."),
      }),
      outputSchema: inviteOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }, ctx) => {
      const tenant = tenantFrom(ctx);
      if (tenant.role !== "admin") return adminOnly("invite members");
      try {
        const db = await adapter();
        const existingUser = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
        if (existingUser) {
          const already = await db.findOne<MemberRow>({
            model: "member",
            where: [
              { field: "organizationId", value: tenant.orgId },
              { field: "userId", value: existingUser.id },
            ],
          });
          if (already) return toolError(`${email} is already in this company. Call list_company_members to see everyone.`);
        }

        const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
        const open = await db.findOne<InvitationRow>({
          model: "invitation",
          where: [
            { field: "organizationId", value: tenant.orgId },
            { field: "email", value: email },
            { field: "status", value: "pending" },
          ],
        });
        let invitation: InvitationRow;
        if (open) {
          invitation = (await db.update<InvitationRow>({
            model: "invitation",
            where: [{ field: "id", value: open.id }],
            update: { role, expiresAt, inviterId: tenant.userId },
          }))!;
        } else {
          invitation = await db.create<Record<string, unknown>, InvitationRow>({
            model: "invitation",
            data: { organizationId: tenant.orgId, email, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: tenant.userId },
          });
        }
        const acceptUrl = new URL(`${ACCEPT_INVITATION_PAGE}?id=${encodeURIComponent(invitation.id)}`, env.BETTER_AUTH_URL).toString();
        const output = { email, role, acceptUrl, expiresAt: expiresAt.toISOString(), reused: Boolean(open) };
        return {
          content: [
            {
              type: "text",
              text:
                `${open ? "Renewed the invitation" : "Invited"} ${email} as ${role}. Send them this link: ${acceptUrl}\n` +
                `It works until ${output.expiresAt}, only for someone signed in as ${email} with a verified email address.`,
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        logToolFailure("invite_member", error, ctx);
        return toolError("The invitation was not saved: the sign-in database could not be reached. Try invite_member again in a moment.");
      }
    },
  );
}

// ---------------------------------------------------------------------------
// remove_member

const removeOutput = z.object({
  email: z.string(),
  removed: z.boolean(),
  invitationsCancelled: z.number().int().describe("Open invitations for this email that were cancelled too."),
});

export function registerRemoveMember(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from the current company by email, and cancel any open invitation for that email. They lose access on their very next call, " +
        "even with a connection that is still signed in. You can't remove yourself or the company's last admin. Admins only. " +
        "Only call it when the user has clearly asked to remove that person. The user confirms first by typing the email: their client shows a form, " +
        "or this tool returns a summary and a confirmation_token to send back once they agree.",
      inputSchema: z.object({ email: emailSchema, confirmation_token: confirmationTokenSchema }),
      outputSchema: removeOutput,
      // Takes access away: destructive. Removing someone already removed
      // changes nothing more: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { email } = args;
      const tenant = tenantFrom(ctx);
      // The role first: a member is refused without being asked to confirm.
      if (tenant.role !== "admin") return adminOnly("remove members");
      try {
        const db = await adapter();
        const cancelInvitations = async () => {
          const cancelled = await db.updateMany({
            model: "invitation",
            where: [
              { field: "organizationId", value: tenant.orgId },
              { field: "email", value: email },
              { field: "status", value: "pending" },
            ],
            update: { status: "canceled" },
          });
          return typeof cancelled === "number" ? cancelled : 0;
        };

        const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
        const member = user
          ? await db.findOne<MemberRow>({
              model: "member",
              where: [
                { field: "organizationId", value: tenant.orgId },
                { field: "userId", value: user.id },
              ],
            })
          : null;
        if (!member) {
          // Cancelling an invitation takes nobody's access away (it can be
          // sent again), so it needs no confirmation.
          const invitationsCancelled = await cancelInvitations();
          const text =
            invitationsCancelled > 0
              ? `${email} was not a member; cancelled their open invitation.`
              : `${email} is not a member of this company. Call list_company_members to see who is.`;
          return { content: [{ type: "text", text }], structuredContent: { email, removed: false, invitationsCancelled } };
        }
        // Refusals come before the confirmation: never ask the user to
        // confirm something that would be refused anyway.
        if (member.userId === tenant.userId) {
          return toolError("You can't remove yourself. Ask another admin of this company to do it.");
        }
        if (isAdminRole(member.role)) {
          const members = await db.findMany<MemberRow>({ model: "member", where: [{ field: "organizationId", value: tenant.orgId }] });
          if (members.filter((m) => isAdminRole(m.role)).length <= 1) {
            return toolError(`${email} is this company's last admin, so they can't be removed. Another admin must join first: invite one with invite_member and role admin.`);
          }
        }

        // Step 16: removing someone is destructive, so the admin types their
        // email to confirm (src/security/confirm.ts). Nothing has changed yet.
        const confirmation = await requireConfirmation(ctx, {
          tool: "remove_member",
          args,
          phrase: email,
          summary: `This removes ${email} from your company: they lose access on their next call, and any open invitation for them is cancelled.`,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an input_required or refusal result, not this tool's output shape
        if (confirmation) return confirmation as any;

        const invitationsCancelled = await cancelInvitations();
        await db.delete({ model: "member", where: [{ field: "id", value: member.id }] });
        return {
          content: [{ type: "text", text: `Removed ${email} from this company. They lose access on their next call.` }],
          structuredContent: { email, removed: true, invitationsCancelled },
        };
      } catch (error) {
        logToolFailure("remove_member", error, ctx);
        return toolError("Nobody was removed: the sign-in database could not be reached. Try remove_member again in a moment.");
      }
    },
  );
}