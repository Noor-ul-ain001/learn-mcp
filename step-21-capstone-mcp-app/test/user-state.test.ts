import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, type Draft, type UserState } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant";
import { acceptInvitation, connectAs, type SignedInUser } from "./auth-flow";
import { callConfirmedTool, callTool } from "./mcp-client";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// The purchase-order draft in the UserState Durable Object (the "consistent
// per-user state" extra). One object per signed-in user per company, named
// from the verified token; it holds the draft and the exact per-user write
// limit, and an alarm clears a draft left for a day.

type DraftResult = { draft: { supplier: string | null; lines: Array<{ sku: string; name: string | null; quantity: number; unit_cost: number | null }>; estimated_total: number } | null };
type Submitted = { po_number: string; total: number; status: string };

let alice: Company, carol: Company, bob: Company;
beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

const stubFor = (user: Pick<SignedInUser, "orgId" | "userId">) => env.USER_STATE.getByName(tenantObjectName(user, "user"));
const poCount = async (user: SignedInUser) =>
  (await callTool<{ purchase_orders: unknown[] }>("list_purchase_orders", { status: "all", limit: 100 }, asUser(user))).structuredContent!.purchase_orders.length;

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

    await callTool("add_to_po_draft", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 7 }] }, asUser(carol.user));
    const elsewhere = await callTool<DraftResult>("view_po_draft", {}, asUser(carolAtAlice));
    expect(elsewhere.structuredContent!.draft).toBeNull();
    await callConfirmedTool("clear_po_draft", {}, asUser(carol.user));
  });

  it("takes no company, user or object name from tool input", async () => {
    for (const extra of [{ userId: bob.user.userId }, { orgId: bob.user.orgId }, { object: tenantObjectName(bob.user) }]) {
      const result = await callTool("view_po_draft", extra, asUser(alice.user));
      expect(JSON.stringify(result)).not.toContain(bob.marker);
    }
    const strict = await callTool("add_to_po_draft", { lines: [{ product: "OIL-1L", quantity: 1, unit_cost: 0.01 }] }, asUser(alice.user));
    expect(strict.isError).toBe(true);
  });
});

describe("a draft purchase order over several messages", () => {
  it("builds, views, submits once, and clears only after the order is saved", async () => {
    const as = asUser(alice.user);
    const before = await poCount(alice.user);

    const first = await callTool<DraftResult>("add_to_po_draft", { lines: [{ product: "cooking oil 1l", quantity: 30 }] }, as);
    expect(first.isError, first.content[0]?.text).toBeFalsy();
    expect(first.structuredContent!.draft!.lines).toEqual([expect.objectContaining({ sku: "OIL-1L", name: "Cooking Oil 1L", quantity: 30 })]);
    expect(first.structuredContent!.draft!.supplier).toBeNull();

    // No supplier yet: refused, nothing saved.
    const early = await callTool("submit_po_draft", {}, as);
    expect(early.isError).toBe(true);
    expect(early.content[0]!.text).toContain("no supplier");

    await callTool("add_to_po_draft", { supplier: "punjab oil mills", lines: [{ product: "OIL-5L", quantity: 4 }] }, as);
    await callTool("add_to_po_draft", { lines: [{ product: "OIL-1L", quantity: 50 }] }, as); // sets, not adds
    const viewed = await callTool<DraftResult>("view_po_draft", {}, as);
    const draft = viewed.structuredContent!.draft!;
    expect(draft.supplier).toBe("Punjab Oil Mills");
    expect(draft.lines.map((l) => [l.sku, l.quantity])).toEqual([["OIL-1L", 50], ["OIL-5L", 4]]);
    expect(draft.lines.every((l) => typeof l.unit_cost === "number")).toBe(true);

    const submitted = await callTool<Submitted>("submit_po_draft", {}, as);
    expect(submitted.isError, submitted.content[0]?.text).toBeFalsy();
    expect(submitted.structuredContent!.status).toBe("pending_approval");
    expect(submitted.structuredContent!.total).toBeCloseTo(draft.estimated_total, 2);
    expect(await poCount(alice.user)).toBe(before + 1);
    expect((await callTool<DraftResult>("view_po_draft", {}, as)).structuredContent!.draft).toBeNull();
  });

  it("never raises a second order when the draft survives a failure after the save", async () => {
    const as = asUser(carol.user);
    await callTool("add_to_po_draft", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 20 }] }, as);
    const kept = await runInDurableObject(stubFor(carol.user), (state: UserState) => state.getDraft());
    const first = await callTool<Submitted>("submit_po_draft", {}, as);
    const before = await poCount(carol.user);

    // The connection dropped after the order was saved but before the draft
    // was cleared: put the same draft back, then retry.
    await runInDurableObject(stubFor(carol.user), (_s: UserState, state) => state.storage.put("draft", kept));
    const retry = await callTool<Submitted>("submit_po_draft", {}, as);
    expect(retry.isError, retry.content[0]?.text).toBeFalsy();
    expect(retry.structuredContent!.po_number).toBe(first.structuredContent!.po_number);
    expect(await poCount(carol.user)).toBe(before);
    expect((await callTool<DraftResult>("view_po_draft", {}, as)).structuredContent!.draft).toBeNull();
  });

  it("refuses another company's supplier or product as 'not found', changing nothing", async () => {
    const as = asUser(bob.user);
    const result = await callTool("add_to_po_draft", { supplier: `${alice.marker} Supplies` }, as);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("No supplier");
    const product = await callTool("add_to_po_draft", { lines: [{ product: alice.privateSku, quantity: 1 }] }, as);
    expect(product.isError).toBe(true);
    expect((await callTool<DraftResult>("view_po_draft", {}, as)).structuredContent!.draft).toBeNull();
  });

  it("is kept per user: a colleague in the same company sees their own draft, not yours", async () => {
    const member = await joinAsMember(bob.user, "Dina Draft");
    await callTool("add_to_po_draft", { lines: [{ product: "OIL-1L", quantity: 4 }] }, asUser(bob.user));
    expect((await callTool<DraftResult>("view_po_draft", {}, asUser(member))).structuredContent!.draft).toBeNull();
    expect((await callConfirmedTool<{ cleared: boolean }>("clear_po_draft", {}, asUser(bob.user))).structuredContent!.cleared).toBe(true);
  });
});

describe("the alarm", () => {
  it("clears a draft left untouched for a day, and keeps one changed since", async () => {
    const stub = stubFor(alice.user);
    const longAgo = Date.now() - DRAFT_TTL_MS - 1000;
    await stub.changeDraft({ supplier: "Punjab Oil Mills", lines: [{ sku: "OIL-1L", quantity: 1 }] }, longAgo);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();

    await stub.changeDraft({ lines: [{ sku: "OIL-1L", quantity: 1 }] });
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
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => callTool("add_to_po_draft", { lines: [{ product: "OIL-1L", quantity: i + 1 }] }, as)));
    const refill = Math.floor((Date.now() - started) / 3_000);
    const refused = results.filter((r) => r.isError);
    expect(refused.length).toBeGreaterThanOrEqual(1);
    expect(results.length - refused.length).toBeLessThanOrEqual(20 + refill);
    const text = refused[0]!.content[0]!.text;
    expect(text).toMatch(/Rate limit reached: each user may make at most 20 changes a minute/);
    expect(text).toMatch(/Try again in \d+ second/);
    expect(text).toContain("Nothing was changed");

    // Reads aren't limited, and another user in the same company has their own limit.
    expect((await callTool("view_po_draft", {}, as)).isError).toBeFalsy();
    expect((await callTool("add_to_po_draft", { lines: [{ product: "OIL-1L", quantity: 1 }] }, asUser(carol.user))).isError).toBeFalsy();
    // Every write tool is limited, not only the draft tools. Drain any write
    // that refilled while the calls above ran (one every 3 seconds) first.
    while (!(await callTool("add_to_po_draft", { lines: [{ product: "OIL-1L", quantity: 1 }] }, as)).isError);
    expect((await callTool("record_stock_movement", { product: "OIL-1L", kind: "sale", quantity: 1 }, as)).content[0]!.text).toContain("Rate limit reached");
    await callConfirmedTool("clear_po_draft", {}, asUser(carol.user));
  });
});
