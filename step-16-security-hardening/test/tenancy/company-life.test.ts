import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { acceptInvitation, chooseCompany, connectAs, signUpAndConnect, type SignedInUser } from "../auth-flow";
import { callConfirmedTool, callTool, rpc } from "../mcp-client";
import { asUser, setUpCompanies, type Company } from "./companies";

// A company's life (book lesson 18.14): an admin invites someone, they join
// and work in two companies by reconnecting, a member is refused admin tools,
// a demoted admin loses them at once, and a removed member loses access on
// their very next call, even with a token that hasn't expired.

let alice: Company;
let bob: Company;

beforeAll(async () => {
  ({ alice, bob } = await setUpCompanies());
});

type Invite = { acceptUrl: string; reused: boolean };
const invitationId = (acceptUrl: string) => new URL(acceptUrl).searchParams.get("id")!;
const markVerified = (email: string) => env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?').bind(email).run();

/** Invites a new person to Alice's company and has them join; returns them connected as Alice's company. */
async function joinAlice(name: string): Promise<SignedInUser> {
  const person = await signUpAndConnect(name);
  const invite = await callTool<Invite>("invite_member", { email: person.email }, asUser(alice.user));
  expect(invite.isError, invite.content[0]?.text).toBeFalsy();
  await markVerified(person.email);
  expect((await acceptInvitation(person, invitationId(invite.structuredContent!.acceptUrl))).status).toBe(200);
  return connectAs(person, alice.user.orgId);
}

describe("invitations", () => {
  it("can't be accepted until the invitee's email is verified, or by anyone else", async () => {
    const dave = await signUpAndConnect("Dave");
    const invite = await callTool<Invite>("invite_member", { email: dave.email }, asUser(alice.user));
    const id = invitationId(invite.structuredContent!.acceptUrl);

    // Not verified yet: the server sends no email, so nobody's address is.
    expect((await acceptInvitation(dave, id)).status).toBeGreaterThanOrEqual(400);
    // Someone else, verified, with the link: refused, it isn't their email.
    const mallory = await signUpAndConnect("Mallory");
    await markVerified(mallory.email);
    expect((await acceptInvitation(mallory, id)).status).toBeGreaterThanOrEqual(400);

    await markVerified(dave.email);
    expect((await acceptInvitation(dave, id)).status).toBe(200);
    const members = await callTool<{ members: Array<{ email: string; role: string }> }>("list_company_members", {}, asUser(alice.user));
    expect(members.structuredContent!.members).toContainEqual(expect.objectContaining({ email: dave.email, role: "member" }));
    expect(members.structuredContent!.members.map((m) => m.email)).not.toContain(mallory.email);
  });

  it("renews an open invitation instead of making a second one, and refuses an existing member", async () => {
    const email = `${crypto.randomUUID()}@example.com`;
    const first = await callTool<Invite>("invite_member", { email }, asUser(alice.user));
    const second = await callTool<Invite>("invite_member", { email, role: "admin" }, asUser(alice.user));
    expect(second.structuredContent!.reused).toBe(true);
    expect(invitationId(second.structuredContent!.acceptUrl)).toBe(invitationId(first.structuredContent!.acceptUrl));
    const self = await callTool("invite_member", { email: alice.user.email }, asUser(alice.user));
    expect(self.isError).toBe(true);
    expect(self.content[0]!.text).toContain("already in this company");
  });

  it("the accept page shows nothing about the company before sign-in", async () => {
    const invite = await callTool<Invite>("invite_member", { email: `${crypto.randomUUID()}@example.com` }, asUser(alice.user));
    const page = await (await fetchPage(invite.structuredContent!.acceptUrl)).text();
    expect(page).toContain("Join a company");
    expect(page).not.toContain(alice.marker);
    const companyName = (await env.AUTH_DB.prepare('SELECT "name" FROM "organization" WHERE "id" = ?').bind(alice.user.orgId).first<{ name: string }>())!.name;
    expect(page).not.toContain(companyName);
  });
});

const fetchPage = (url: string) => exports.default.fetch(new Request(url));

describe("one person in two companies", () => {
  it("picks each in turn by reconnecting, and each connection sees only that company", async () => {
    const erin = await joinAlice("Erin");
    expect(erin.orgId).toBe(alice.user.orgId);
    const inAlice = await callTool("list_orders", { customer: "Alice Secret" }, asUser(erin));
    expect(JSON.stringify(inAlice)).toContain(alice.privateOrderNo);

    const companies = await callTool<{ companies: Array<{ role: string; current: boolean }> }>("list_my_companies", {}, asUser(erin));
    expect(companies.structuredContent!.companies).toHaveLength(2);
    expect(companies.structuredContent!.companies.filter((c) => c.current)).toHaveLength(1);
    expect(companies.content[0]!.text).toMatch(/connect again/i);
    // No company IDs in the reply: no tool takes one.
    expect(JSON.stringify(companies)).not.toContain(alice.user.orgId);

    // Back to her own company: a new token for it, and Alice's data is gone.
    const own = (await env.AUTH_DB.prepare('SELECT "organizationId" AS id FROM "member" WHERE "userId" = ? AND "organizationId" <> ?')
      .bind(erin.userId, alice.user.orgId)
      .first<{ id: string }>())!.id;
    const erinOwn = await connectAs(erin, own);
    expect(erinOwn.orgId).toBe(own);
    const inOwn = await callTool("list_orders", { customer: "Alice Secret" }, asUser(erinOwn));
    expect(JSON.stringify(inOwn)).not.toContain(alice.privateOrderNo);

    // And back again: the first company works on a fresh connection too.
    const erinAgain = await connectAs(erin, alice.user.orgId);
    expect(erinAgain.orgId).toBe(alice.user.orgId);
  });

  it("can't pick Bob's company, which she doesn't belong to", async () => {
    const erin = await joinAlice("Erin Two");
    expect((await chooseCompany(erin, bob.user.orgId)).status).toBeGreaterThanOrEqual(400);
  });
});

describe("roles are read on every request", () => {
  it("a member is refused every admin tool with a 403-style error", async () => {
    const frank = await joinAlice("Frank");
    for (const [tool, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "x@example.com" }],
      ["remove_member", { email: alice.user.email }],
      ["list_company_members", {}],
    ] as const) {
      const result = await callTool(tool, args, asUser(frank));
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]!.text, tool).toContain("Forbidden (403)");
    }
    // ...but can read the settings.
    expect((await callTool("get_company_settings", {}, asUser(frank))).isError).toBeFalsy();
  });

  it("a demoted admin loses admin tools on the next call, with the same token", async () => {
    const grace = await signUpAndConnect("Grace");
    expect((await callTool("update_company_settings", { fiscalYearStartMonth: 1 }, asUser(grace))).isError).toBeFalsy();
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", grace.userId).run();
    const after = await callTool("update_company_settings", { fiscalYearStartMonth: 4 }, asUser(grace));
    expect(after.isError).toBe(true);
    expect(after.content[0]!.text).toContain("Forbidden (403)");
  });
});

describe("removal", () => {
  it("a removed member loses access on their very next call, with an unexpired token", async () => {
    const henry = await joinAlice("Henry");
    expect((await callTool("list_orders", { limit: 1 }, asUser(henry))).isError).toBeFalsy();

    const removed = await callConfirmedTool<{ removed: boolean }>("remove_member", { email: henry.email }, asUser(alice.user));
    expect(removed.structuredContent!.removed).toBe(true);

    const reply = await rpc("tools/list", {}, undefined, asUser(henry)).catch((error: Error) => error);
    // The guard answers 403 before the MCP server runs (rpc expects 200, so it throws).
    expect(String(reply)).toMatch(/403/);
    // And he can't pick Alice's company when he connects again.
    expect((await chooseCompany(henry, alice.user.orgId)).status).toBeGreaterThanOrEqual(400);
  });

  it("refuses removing yourself or the last admin, and cancels an open invitation", async () => {
    const self = await callTool("remove_member", { email: alice.user.email }, asUser(alice.user));
    expect(self.isError).toBe(true);
    expect(self.content[0]!.text).toContain("can't remove yourself");

    const email = `${crypto.randomUUID()}@example.com`;
    const invite = await callTool<Invite>("invite_member", { email }, asUser(alice.user));
    const cancelled = await callTool<{ removed: boolean; invitationsCancelled: number }>("remove_member", { email }, asUser(alice.user));
    expect(cancelled.structuredContent).toMatchObject({ removed: false, invitationsCancelled: 1 });
    const status = await env.AUTH_DB.prepare('SELECT "status" FROM "invitation" WHERE "id" = ?')
      .bind(invitationId(invite.structuredContent!.acceptUrl))
      .first<{ status: string }>();
    expect(status!.status).toBe("canceled");
  });

  it("an admin of another company can't remove anyone from Alice's", async () => {
    const henry = await joinAlice("Henry Two");
    const attempt = await callTool<{ removed: boolean }>("remove_member", { email: henry.email }, asUser(bob.user));
    expect(attempt.structuredContent?.removed ?? false).toBe(false);
    const stillThere = await callTool("list_orders", { limit: 1 }, asUser(henry));
    expect(stillThere.isError).toBeFalsy();
  });
});
