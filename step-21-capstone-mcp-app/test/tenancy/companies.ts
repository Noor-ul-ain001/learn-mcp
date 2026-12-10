import { env, exports } from "cloudflare:workers";
import { acceptInvitation, connectAs, signUpAndConnect, type SignedInUser } from "../auth-flow";
import { callTool, currentUser, withToken, type McpFetch } from "../mcp-client";
import { addPrivateProduct, seedCompany } from "../inventory-db";

// The companies of the cross-tenant suite: Alice, Carol and Bob, three
// companies in the one shared database, kept apart by row-level security.
// Each has the sample data (the same suppliers, SKUs and PO numbers) plus a
// supplier and product only they have, so any leak shows up as that marker
// in someone else's reply.

export interface Company {
  user: SignedInUser;
  /** Text only this company has. */
  marker: string;
  /** The SKU of the product only this company has. */
  privateSku: string;
}

export const asUser = (user: SignedInUser): McpFetch => withToken(user.accessToken, (request) => exports.default.fetch(request));

/** Puts a company on a dedicated database binding (the router in src/db.ts), as step 7 did. */
export async function makeDedicated(orgId: string, binding: string): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenant" ("org_id", "tier", "database_binding") VALUES (?, 'dedicated', ?)
     ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'dedicated', "database_binding" = excluded."database_binding"`,
  )
    .bind(orgId, binding)
    .run();
}

async function company(user: SignedInUser, marker: string): Promise<Company> {
  await seedCompany(user.orgId);
  const privateSku = await addPrivateProduct(user.orgId, marker);
  return { user, marker, privateSku };
}

/** Alice, Carol and Bob, each with data. */
export async function setUpCompanies(): Promise<{ alice: Company; carol: Company; bob: Company }> {
  const alice = await company(currentUser(), "Alice Secret");
  const carol = await company(await signUpAndConnect("Carol"), "Carol Secret");
  const bob = await company(await signUpAndConnect("Bob"), "Bob Secret");
  return { alice, carol, bob };
}

/**
 * Invites a new person into `admin`'s company as a member, has them accept,
 * and returns them connected to that company. The same path a real member
 * takes (invite_member, a verified email, the accept page), used from step 10
 * on wherever a test needs a member who is not an admin.
 */
export async function joinAsMember(admin: SignedInUser, name: string): Promise<SignedInUser> {
  const person = await signUpAndConnect(name);
  const invite = await callTool<{ acceptUrl: string }>("invite_member", { email: person.email }, asUser(admin));
  if (invite.isError) throw new Error(`invite_member failed: ${invite.content[0]?.text}`);
  await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?').bind(person.email).run();
  const accepted = await acceptInvitation(person, new URL(invite.structuredContent!.acceptUrl).searchParams.get("id")!);
  if (accepted.status !== 200) throw new Error(`Accepting the invitation failed with HTTP ${accepted.status}`);
  return connectAs(person, admin.orgId);
}
