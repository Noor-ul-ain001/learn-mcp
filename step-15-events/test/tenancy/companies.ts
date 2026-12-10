import { env, exports } from "cloudflare:workers";
import { acceptInvitation, connectAs, signUpAndConnect, type SignedInUser } from "../auth-flow";
import { callTool, currentUser, withToken, type McpFetch } from "../mcp-client";
import { addPrivateOrder, seedCompany } from "../sales-db";

// The companies of the cross-tenant suite:
//
//   Alice  shared tier     the shared database, with Carol's company beside her
//   Carol  shared tier     the shared database
//   Bob    dedicated tier  the enterprise database (TENANT_DB_ENTERPRISE)
//
// Each has the sample data plus one private order with a customer only they
// have, so any leak shows up as that name in someone else's reply.

export interface Company {
  user: SignedInUser;
  /** Text only this company has. */
  marker: string;
  /** The private order's number. */
  privateOrderNo: string;
  /** The owner connection string of the database this company's rows are in. */
  database: string;
}

export const asUser = (user: SignedInUser): McpFetch => withToken(user.accessToken, (request) => exports.default.fetch(request));

/** Puts a company on its own database, as `npm run tenant:tier` does. */
export async function makeDedicated(orgId: string, binding = "TENANT_DB_ENTERPRISE"): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenant" ("org_id", "tier", "database_binding") VALUES (?, 'dedicated', ?)
     ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'dedicated', "database_binding" = excluded."database_binding"`,
  )
    .bind(orgId, binding)
    .run();
}

async function company(user: SignedInUser, marker: string, database: string): Promise<Company> {
  await seedCompany(user.orgId, database);
  const privateOrderNo = await addPrivateOrder(user.orgId, `${marker} Traders`, database);
  return { user, marker, privateOrderNo, database };
}

/** Alice (shared), Carol (shared) and Bob (dedicated), each with data. */
export async function setUpCompanies(): Promise<{ alice: Company; carol: Company; bob: Company }> {
  const alice = await company(currentUser(), "Alice Secret", env.TEST_OWNER_DATABASE_URL);
  const carol = await company(await signUpAndConnect("Carol"), "Carol Secret", env.TEST_OWNER_DATABASE_URL);
  const bobUser = await signUpAndConnect("Bob");
  await makeDedicated(bobUser.orgId);
  const bob = await company(bobUser, "Bob Secret", env.TEST_ENTERPRISE_OWNER_DATABASE_URL);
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
