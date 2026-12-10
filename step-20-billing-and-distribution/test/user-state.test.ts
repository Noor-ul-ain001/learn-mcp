import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, type Draft, type UserState } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant";
import { acceptInvitation, connectAs, type SignedInUser } from "./auth-flow";
import { callConfirmedTool, callTool } from "./mcp-client";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// Step 11: the UserState Durable Object. One per signed-in user per company,
// named from the verified token; it holds the draft order and the exact
// per-user write limit, and an alarm clears a draft left for a day.

type DraftResult = { draft: { customer: string | null; lines: Array<{ product: string; quantity: number; unit_price: number | null }>; estimated_total: number } | null };
type Submitted = { order_no: string; total: number; already_submitted: boolean };

let alice: Company, carol: Company, bob: Company;
beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

const stubFor = (user: Pick<SignedInUser, "orgId" | "userId">) => env.USER_STATE.getByName(tenantObjectName(user, "user"));
const orderCount = async (user: SignedInUser) =>
  (await callTool<{ orders: unknown[] }>("list_orders", { customer: "Karachi Foods", limit: 50 }, asUser(user))).structuredContent!.orders.length;

describe("naming", () => {
  it("names the object from the verified company and user, so the same person in two companies gets two objects", async () => {
    // Carol joins Alice's company too: the same user ID, a second company.
    const invite = await callTool<{ acceptUrl: string }>("invite_member", { email: carol.user.email }, asUser(alice.user));
    await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?').bind(carol.user.email).run();
    expect((await acceptInvitation(carol.user, new URL(invite.structuredContent!.acceptUrl).searchParams.get("id")!)).status).toBe(200);
    const carolAtAlice = await connectAs(carol.user, alice.user.orgId);
    expect(carolAtAlice.userId).toBe(carol.user.userId);

    expect(tenantObjectName(carol.user)).toBe(`org:${carol.user.orgId}:user:${carol.user.userId}`);
    expect(tenantObjectName(carolAtAlice)).not.toBe(tenantObjectName(carol.user));
    expect(stubFor(carolAtAlice).id.equals(stubFor(carol.user).id)).toBe(false);

    await callTool("add_to_draft", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 7 }] }, asUser(carol.user));
    const elsewhere = await callTool<DraftResult>("view_draft", {}, asUser(carolAtAlice));
    expect(elsewhere.structuredContent!.draft).toBeNull();
    await callConfirmedTool("clear_draft", {}, asUser(carol.user));
  });

  it("takes no company, user or object name from tool input", async () => {
    for (const extra of [{ userId: bob.user.userId }, { orgId: bob.user.orgId }, { object: tenantObjectName(bob.user) }]) {
      const result = await callTool("view_draft", extra, asUser(alice.user));
      // The extra field is ignored or refused; either way only Alice's own (empty) draft is shown.
      expect(JSON.stringify(result)).not.toContain(bob.marker);
    }
    const strict = await callTool("add_to_draft", { items: [{ product: "Cooking Oil 1L", quantity: 1, unit_price: 0.01 }] }, asUser(alice.user));
    expect(strict.isError).toBe(true);
  });
});

describe("a draft order over several messages", () => {
  it("builds, views, submits once, and clears only after the order is saved", async () => {
    const as = asUser(alice.user);
    const before = await orderCount(alice.user);

    const first = await callTool<DraftResult>("add_to_draft", { items: [{ product: "cooking oil 1l", quantity: 3 }] }, as);
    expect(first.isError, first.content[0]?.text).toBeFalsy();
    expect(first.structuredContent!.draft!.lines).toEqual([expect.objectContaining({ product: "Cooking Oil 1L", quantity: 3 })]);
    expect(first.structuredContent!.draft!.customer).toBeNull();

    // No customer yet: refused, nothing saved.
    const early = await callTool("submit_draft", {}, as);
    expect(early.isError).toBe(true);
    expect(early.content[0]!.text).toContain("no customer");

    await callTool("add_to_draft", { customer: "karachi foods", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }, as);
    await callTool("add_to_draft", { items: [{ product: "Cooking Oil 1L", quantity: 5 }] }, as); // sets, not adds
    const viewed = await callTool<DraftResult>("view_draft", {}, as);
    const draft = viewed.structuredContent!.draft!;
    expect(draft.customer).toBe("Karachi Foods");
    expect(draft.lines.map((l) => [l.product, l.quantity])).toEqual([["Cooking Oil 1L", 5], ["Basmati Rice 5kg", 1]]);
    expect(draft.lines.every((l) => typeof l.unit_price === "number")).toBe(true);

    const submitted = await callTool<Submitted>("submit_draft", {}, as);
    expect(submitted.isError, submitted.content[0]?.text).toBeFalsy();
    expect(submitted.structuredContent!.already_submitted).toBe(false);
    expect(submitted.structuredContent!.total).toBeCloseTo(draft.estimated_total, 2);
    expect(await orderCount(alice.user)).toBe(before + 1);
    expect((await callTool<DraftResult>("view_draft", {}, as)).structuredContent!.draft).toBeNull();
  });

  it("never makes a second order when the draft survives a failure after the save", async () => {
    const as = asUser(carol.user);
    await callTool("add_to_draft", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 2 }] }, as);
    const kept = await runInDurableObject(stubFor(carol.user), (state: UserState) => state.getDraft());
    const first = await callTool<Submitted>("submit_draft", {}, as);
    const before = await orderCount(carol.user);

    // The connection dropped after the order was saved but before the draft
    // was cleared: put the same draft back, then retry.
    await runInDurableObject(stubFor(carol.user), (_s: UserState, state) => state.storage.put("draft", kept));
    const retry = await callTool<Submitted>("submit_draft", {}, as);
    expect(retry.isError, retry.content[0]?.text).toBeFalsy();
    expect(retry.structuredContent!.already_submitted).toBe(true);
    expect(retry.structuredContent!.order_no).toBe(first.structuredContent!.order_no);
    expect(await orderCount(carol.user)).toBe(before);
    expect((await callTool<DraftResult>("view_draft", {}, as)).structuredContent!.draft).toBeNull();
  });

  it("refuses another company's customer or product as 'not found', changing nothing", async () => {
    const as = asUser(bob.user);
    const result = await callTool("add_to_draft", { customer: `${alice.marker} Customer` }, as);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("No customer named");
    expect((await callTool<DraftResult>("view_draft", {}, as)).structuredContent!.draft).toBeNull();
  });

  it("is kept per user: a colleague in the same company sees their own draft, not yours", async () => {
    const member = await joinAsMember(bob.user, "Dina Draft");
    await callTool("add_to_draft", { items: [{ product: "Cooking Oil 1L", quantity: 4 }] }, asUser(bob.user));
    expect((await callTool<DraftResult>("view_draft", {}, asUser(member))).structuredContent!.draft).toBeNull();
    expect((await callConfirmedTool<{ cleared: boolean }>("clear_draft", {}, asUser(bob.user))).structuredContent!.cleared).toBe(true);
  });
});

describe("the alarm", () => {
  it("clears a draft left untouched for a day, and keeps one changed since", async () => {
    const stub = stubFor(alice.user);
    const longAgo = Date.now() - DRAFT_TTL_MS - 1000;
    await stub.changeDraft({ customer: "Karachi Foods", lines: [{ product: "Cooking Oil 1L", quantity: 1 }] }, longAgo);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();

    await stub.changeDraft({ lines: [{ product: "Cooking Oil 1L", quantity: 1 }] });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const still = (await stub.getDraft()) as Draft;
    expect(still.lines).toHaveLength(1);
    await stub.clearDraft();
  });
});

describe("the write rate limit", () => {
  it("lets exactly 20 of 30 truly simultaneous writes through", async () => {
    const stub = env.USER_STATE.getByName("org:test-org:user:burst");
    const decisions = await Promise.all(Array.from({ length: 30 }, () => stub.takeWrite(20, 60_000, 1_000_000)));
    expect(decisions.filter((d) => d.allowed)).toHaveLength(20);
    const refused = decisions.find((d) => !d.allowed);
    expect(refused).toMatchObject({ allowed: false, limit: 20, retryAfterSeconds: 3 });
    // A minute later the bucket is full again.
    expect((await stub.takeWrite(20, 60_000, 1_060_000)).allowed).toBe(true);
  });

  it("refuses a user's writes beyond 20 a minute through the tools with a clear, recoverable error, and leaves reads and other users alone", async () => {
    const member = await joinAsMember(carol.user, "Riya Rapid");
    const as = asUser(member);
    // The bucket refills one write every 3 seconds, so when the machine is
    // slow and these calls take a few seconds, a write or two more may get
    // through. The test allows for that instead of depending on timing.
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => callTool("add_to_draft", { items: [{ product: "Cooking Oil 1L", quantity: i + 1 }] }, as)));
    const refill = Math.floor((Date.now() - started) / 3_000);
    const refused = results.filter((r) => r.isError);
    expect(refused.length).toBeGreaterThanOrEqual(1);
    expect(results.length - refused.length).toBeLessThanOrEqual(20 + refill);
    const text = refused[0]!.content[0]!.text;
    expect(text).toMatch(/Rate limit reached: each user may make at most 20 changes a minute/);
    expect(text).toMatch(/Try again in \d+ second/);
    expect(text).toContain("Nothing was changed");

    // Reads aren't limited, and another user in the same company has their own limit.
    expect((await callTool("view_draft", {}, as)).isError).toBeFalsy();
    expect((await callTool("add_to_draft", { items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, asUser(carol.user))).isError).toBeFalsy();
    // Every write tool is limited, not only the draft tools. Drain any write
    // that refilled while the calls above ran (one every 3 seconds) first.
    while (!(await callTool("add_to_draft", { items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, as)).isError);
    expect((await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, as)).content[0]!.text).toContain("Rate limit reached");
    await callConfirmedTool("clear_draft", {}, asUser(carol.user));
  });
});
