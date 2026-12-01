// Step 11: the UserState Durable Object. One object per company + user (never from tool input), a draft order
// built over several calls and saved to Neon by submit_draft, a per-user rate limit, and an alarm that clears
// drafts left untouched for 24 hours.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, RATE_LIMIT, userStateFor, type Draft, type UserState } from "../src/user-state";
import { asOwner, deleteCompanyData, orgOf, seedOneSale, signUpAndConnect, tool, confirmedTool } from "./helpers";

type Co = { token: string; org: string; userId: string };
let a: Co;
let b: Co;

beforeAll(async () => {
  const ua = await signUpAndConnect("DraftA");
  const ub = await signUpAndConnect("DraftB");
  a = { token: ua.token, userId: ua.userId, org: await orgOf(ua.userId) };
  b = { token: ub.token, userId: ub.userId, org: await orgOf(ub.userId) };
  await seedOneSale(a.org, "shared", "Draft A Customer");
  await seedOneSale(b.org, "shared", "Draft B Customer");
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(a.org);
  await deleteCompanyData(b.org);
}, 60_000);

describe("step 11: UserState naming", () => {
  it("the same user id in two companies gets two different objects that never share state", async () => {
    const sameUser = "user-123";
    const one = { orgId: "org-one", userId: sameUser };
    const two = { orgId: "org-two", userId: sameUser };
    expect(tenantObjectName(one)).toBe("org:org-one:user:user-123");
    expect(env.USER_STATE.idFromName(tenantObjectName(one)).toString()).not.toBe(env.USER_STATE.idFromName(tenantObjectName(two)).toString());

    await userStateFor(one).updateDraft(one, { customer: "Only In Org One", items: [{ product: "P", quantity: 2 }] });
    expect(await userStateFor(two).getDraft(two)).toBeNull();
    expect((await userStateFor(one).getDraft(one))?.customer).toBe("Only In Org One");
  });

  it("an object refuses a caller whose company or user is not its owner", async () => {
    const owner = { orgId: "org-x", userId: "u-1" };
    const stub = userStateFor(owner);
    await stub.updateDraft(owner, { customer: "Owner's customer" });
    const stranger = { orgId: "org-y", userId: "u-1" };
    expect(await stub.getDraft(stranger)).toBeNull();
    expect(await stub.updateDraft(stranger, { customer: "x" })).toMatchObject({ ok: false });
    expect(await stub.clearDraft(stranger)).toBe(false);
    expect((await stub.getDraft(owner))?.customer).toBe("Owner's customer");
  });
});

describe("step 11: draft order tools", () => {
  it("builds a draft over several calls, submits it to Neon, and clears it only after the order is saved", async () => {
    await confirmedTool(a.token, "clear_draft", {});
    let r = await tool(a.token, "add_to_draft", { customer: "draft a customer" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.customer).toBe("Draft A Customer"); // stored with the database's spelling
    r = await tool(a.token, "add_to_draft", { items: [{ product: "test product", quantity: 2 }] });
    r = await tool(a.token, "add_to_draft", { items: [{ product: "Test Product", quantity: 4 }] }); // same product: replaces
    expect(r.structuredContent.items).toEqual([{ product: "Test Product", quantity: 4 }]);
    expect((await tool(a.token, "view_draft", {})).structuredContent.items).toHaveLength(1);

    const before = await asOwner(async (db) => Number((await db.query(`SELECT count(*) AS n FROM orders WHERE org_id = $1`, [a.org])).rows[0].n));
    const sub = await tool(a.token, "submit_draft", {});
    expect(sub.isError).toBeFalsy();
    expect(sub.structuredContent).toMatchObject({ customer: "Draft A Customer", total: 2000 });
    const after = await asOwner(async (db) => Number((await db.query(`SELECT count(*) AS n FROM orders WHERE org_id = $1`, [a.org])).rows[0].n));
    expect(after).toBe(before + 1);
    expect((await tool(a.token, "view_draft", {})).structuredContent.items).toEqual([]);
    // Submitting again: nothing to submit, no second order.
    expect((await tool(a.token, "submit_draft", {})).isError).toBe(true);
  });

  it("keeps the draft when saving fails, and refuses names from another company", async () => {
    await confirmedTool(a.token, "clear_draft", {});
    const other = await tool(a.token, "add_to_draft", { customer: "Draft B Customer" });
    expect(other.isError).toBe(true);
    expect(JSON.stringify(other)).not.toContain(b.org);
    await tool(a.token, "add_to_draft", { customer: "Draft A Customer", items: [{ product: "Test Product", quantity: 1 }] });
    // Make saving fail after the draft was built: the product disappears from the catalog.
    await asOwner((db) => db.query(`UPDATE products SET name = 'Renamed Product' WHERE org_id = $1`, [a.org]));
    try {
      const sub = await tool(a.token, "submit_draft", {});
      expect(sub.isError).toBe(true);
      expect(sub.content[0].text).toContain("Your draft is unchanged");
      expect((await tool(a.token, "view_draft", {})).structuredContent.items).toEqual([{ product: "Test Product", quantity: 1 }]);
    } finally {
      await asOwner((db) => db.query(`UPDATE products SET name = 'Test Product' WHERE org_id = $1`, [a.org]));
    }
    expect((await tool(a.token, "submit_draft", {})).isError).toBeFalsy();
  });

  it("one user's draft is never visible to another company's user", async () => {
    await confirmedTool(a.token, "clear_draft", {});
    await confirmedTool(b.token, "clear_draft", {});
    await tool(a.token, "add_to_draft", { customer: "Draft A Customer", org_id: b.org, user_id: b.userId });
    const seen = await tool(b.token, "view_draft", { org_id: a.org, user_id: a.userId });
    expect(JSON.stringify(seen)).not.toContain("Draft A Customer");
    expect(seen.structuredContent.customer).toBeNull();
  });

  it("validates input: empty calls, quantity 0 removes a line, future dates", async () => {
    await confirmedTool(a.token, "clear_draft", {});
    expect((await tool(a.token, "add_to_draft", {})).isError).toBe(true);
    await tool(a.token, "add_to_draft", { items: [{ product: "Test Product", quantity: 3 }] });
    const removed = await tool(a.token, "add_to_draft", { items: [{ product: "Test Product", quantity: 0 }] });
    expect(removed.structuredContent.items).toEqual([]);
    expect((await tool(a.token, "add_to_draft", { order_date: "2999-01-01" })).isError).toBe(true);
    expect((await tool(a.token, "submit_draft", {})).isError).toBe(true); // no products
  });
});

describe("step 11: rate limit and alarm", () => {
  it(`allows ${RATE_LIMIT} write calls a minute, then returns a recoverable error and writes nothing`, async () => {
    const u = await signUpAndConnect("Limited");
    for (let i = 0; i < RATE_LIMIT; i++) expect((await confirmedTool(u.token, "clear_draft", {})).isError, `call ${i + 1}`).toBeFalsy();
    const over = await confirmedTool(u.token, "clear_draft", {});
    expect(over.isError).toBe(true);
    expect(over.content[0].text).toMatch(/Rate limit reached.*Wait \d+ second/);
    // Every write tool is limited, read tools are not.
    expect((await tool(u.token, "update_company_settings", { currency: "USD" })).content[0].text).toContain("Rate limit");
    expect((await tool(u.token, "view_draft", {})).isError).toBeFalsy();
    // Another user is not affected.
    expect((await confirmedTool(a.token, "clear_draft", {})).isError).toBeFalsy();
  });

  it("the window slides: calls older than a minute no longer count", async () => {
    const owner = { orgId: "org-rate", userId: "u-rate" };
    const stub = userStateFor(owner);
    const t0 = 1_000_000;
    for (let i = 0; i < RATE_LIMIT; i++) expect((await stub.hitRateLimit(owner, t0)).ok).toBe(true);
    const blocked = await stub.hitRateLimit(owner, t0 + 30_000);
    expect(blocked).toEqual({ ok: false, retryAfterSeconds: 30 });
    expect((await stub.hitRateLimit(owner, t0 + 60_001)).ok).toBe(true);
  });

  it("an alarm clears a draft left untouched for 24 hours, but not a recently changed one", async () => {
    const owner = { orgId: "org-alarm", userId: "u-alarm" };
    const stub = userStateFor(owner);
    await stub.updateDraft(owner, { customer: "C", items: [{ product: "P", quantity: 1 }] });
    // Untouched for longer than a day: the alarm removes it.
    await runInDurableObject(stub, async (_obj: UserState, state) => {
      const d = (await state.storage.get<Draft>("draft"))!;
      await state.storage.put("draft", { ...d, updatedAt: Date.now() - DRAFT_TTL_MS - 1000 });
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft(owner)).toBeNull();

    // Changed recently: the alarm keeps it and reschedules.
    await stub.updateDraft(owner, { customer: "Fresh" });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.getDraft(owner))?.customer).toBe("Fresh");
    await runInDurableObject(stub, async (_obj: UserState, state) => expect(await state.storage.getAlarm()).not.toBeNull());
  });
});
