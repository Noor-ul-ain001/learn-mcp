// Step 7 part 5: company tools. Settings (Neon + KV cache), companies, invite, remove, and reconnecting to switch.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { asOwner, makeEnterprise, mcp, orgOf, signInAndConnect, signUpAndConnect, tool, confirmedTool, type Which } from "./helpers";

const settingsRow = (orgId: string, which: Which) =>
  asOwner(async (db) => (await db.query(`SELECT currency FROM company_settings WHERE org_id = $1`, [orgId])).rows[0], which);
const demote = (userId: string) => env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(userId).run();

describe("step 07: company settings", () => {
  it("starts with the defaults, and an admin's update is read back (cache cleared)", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    expect((await tool(ali.token, "get_company_settings", {})).structuredContent).toEqual({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 0 });
    // The first read put the defaults in KV under the company's own key.
    expect(await env.CACHE.get(`org:${org}:settings`, "json")).toMatchObject({ currency: "PKR" });

    const upd = await tool(ali.token, "update_company_settings", { currency: "USD", sales_threshold: 50000 });
    expect(upd.isError).toBeFalsy();
    expect(await env.CACHE.get(`org:${org}:settings`)).toBeNull();
    expect((await tool(ali.token, "get_company_settings", {})).structuredContent).toEqual({ currency: "USD", fiscalYearStartMonth: 7, salesThreshold: 50000 });
    expect(await settingsRow(org, "shared")).toEqual({ currency: "USD" });
  });

  it("a member can read settings but not change them", async () => {
    const sara = await signUpAndConnect("Sara");
    await demote(sara.userId);
    expect((await tool(sara.token, "get_company_settings", {})).isError).toBeFalsy();
    const res = await tool(sara.token, "update_company_settings", { currency: "EUR" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("403");
  });

  it("one company's settings never reach another (separate rows and cache keys)", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    await tool(ali.token, "update_company_settings", { currency: "GBP" });
    expect((await tool(sara.token, "get_company_settings", {})).structuredContent.currency).toBe("PKR");
  });

  it("an enterprise company's settings are stored in its own database", async () => {
    const ent = await signUpAndConnect("Ent");
    const org = await orgOf(ent.userId);
    await makeEnterprise(org);
    expect((await tool(ent.token, "update_company_settings", { currency: "AED" })).isError).toBeFalsy();
    expect(await settingsRow(org, "enterprise")).toEqual({ currency: "AED" });
    expect(await settingsRow(org, "shared")).toBeUndefined();
    await asOwner((db) => db.query(`DELETE FROM company_settings WHERE org_id = $1`, [org]), "enterprise");
  });

  it("refuses an empty update with a clear message", async () => {
    const ali = await signUpAndConnect("Ali");
    const res = await tool(ali.token, "update_company_settings", {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Nothing to change");
  });
});

describe("step 07: companies, invite, switch and remove", () => {
  it("an invited person joins on sign-up, lists both companies, and reconnects to switch", async () => {
    const ali = await signUpAndConnect("Ali");
    const aliOrg = await orgOf(ali.userId);
    const email = `zara-${crypto.randomUUID()}@example.com`;
    expect((await tool(ali.token, "invite_member", { email, role: "member" })).isError).toBeFalsy();

    // Zara signs up: her own company, plus Ali's from the invitation. Her first connection picks her own company.
    const zara = await signUpAndConnect("Zara", email);
    const mine = (await tool(zara.token, "list_my_companies", {})).structuredContent.companies;
    expect(mine).toHaveLength(2);
    expect(mine.filter((c: { current: boolean }) => c.current)).toHaveLength(1);

    // Reconnect and pick Ali's company: this token speaks for Ali's company, as a member.
    const inAli = await signInAndConnect(email, aliOrg);
    const now = (await tool(inAli.token, "list_my_companies", {})).structuredContent.companies;
    expect(now.find((c: { current: boolean }) => c.current)).toMatchObject({ name: "Ali's company", role: "member" });
    // The older token still speaks for the company it was made for: tokens never switch.
    expect((await tool(zara.token, "list_my_companies", {})).structuredContent.companies.find((c: { current: boolean }) => c.current).name).toBe("Zara's company");

    // A member can't invite or remove.
    expect((await tool(inAli.token, "invite_member", { email: "x@example.com" })).content[0].text).toContain("403");
    expect((await confirmedTool(inAli.token, "remove_member", { email: ali.email })).content[0].text).toContain("403");

    // Ali removes Zara: her Ali-company token is refused on its next call; her own company still works.
    expect((await confirmedTool(ali.token, "remove_member", { email })).isError).toBeFalsy();
    expect((await mcp(inAli.token, "tools/list")).res.status).toBe(403);
    expect((await mcp(zara.token, "tools/list")).res.status).toBe(200);
  });

  it("an existing user is added on their next sign-in, as the invited role", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const aliOrg = await orgOf(ali.userId);
    await tool(ali.token, "invite_member", { email: sara.email, role: "admin" });
    const inAli = await signInAndConnect(sara.email, aliOrg);
    const current = (await tool(inAli.token, "list_my_companies", {})).structuredContent.companies.find((c: { current: boolean }) => c.current);
    expect(current).toMatchObject({ name: "Ali's company", role: "admin" });
  });

  it("can't invite an existing member, and can't remove the last admin", async () => {
    const ali = await signUpAndConnect("Ali");
    expect((await tool(ali.token, "invite_member", { email: ali.email })).content[0].text).toContain("already a member");
    const res = await confirmedTool(ali.token, "remove_member", { email: ali.email });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("only admin");
  });

  it("removing an email that isn't in the company changes nothing", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const res = await confirmedTool(ali.token, "remove_member", { email: sara.email });
    expect(res.isError).toBe(true);
    // Sara is still in her own company.
    expect((await mcp(sara.token, "tools/list")).res.status).toBe(200);
  });

  it("an expired invitation is not accepted", async () => {
    const ali = await signUpAndConnect("Ali");
    const email = `late-${crypto.randomUUID()}@example.com`;
    await tool(ali.token, "invite_member", { email });
    await env.AUTH_DB.prepare(`UPDATE invitation SET expiresAt = '2000-01-01T00:00:00.000Z' WHERE email = ?`).bind(email).run();
    const late = await signUpAndConnect("Late", email);
    expect((await tool(late.token, "list_my_companies", {})).structuredContent.companies).toHaveLength(1);
  });
});
