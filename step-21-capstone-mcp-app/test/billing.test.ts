import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlanId } from "../src/billing/plans";
import { loadPlan } from "../src/billing/store";
import { signPayload } from "../src/billing/stripe";
import { companyUsageFor } from "../src/state/user-state-client";
import { currentMembership, type TenantContext } from "../src/tenant";
import type { MyPlan } from "../src/widgets/contracts";
import { signUpAndConnect, type SignedInUser } from "./auth-flow";
import { callConfirmedTool, callTool, callToolWithElicitation, rpc } from "./mcp-client";
import { seedCompany } from "./inventory-db";
import { asSuperuser } from "./pg";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// Self-serve billing can't be tricked. Every check the step's checklist names:
//   - a member who isn't an admin can't upgrade;
//   - a Checkout session recorded against company A can't change B's plan,
//     even when the event's metadata names B;
//   - the same event twice changes the plan once; an older event after a
//     newer one doesn't undo it;
//   - twenty calls at once can't pass the usage limit;
//   - a cancellation while a purchase order waits for approval stops it at
//     its next run-time check (it is never sent);
// plus the plan check on every call, the cost confirmation, URL-mode
// checkout, and per-company usage. Stripe itself is never called: fetch to
// api.stripe.com is stubbed below, and webhooks are signed here with the
// test secret from vitest.config.ts, exactly as Stripe signs them.

const WEBHOOK_SECRET = "whsec_test_only_for_tests_0000000000";

let alice: Company, carol: Company;
const sessionsCreated: string[] = [];

const rand = () => crypto.randomUUID().replaceAll("-", "");

beforeAll(async () => {
  ({ alice, carol } = await setUpCompanies());
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://api.stripe.com/")) return realFetch(input, init);
    if (url.includes("/v1/prices")) {
      const key = new URL(url).searchParams.get("lookup_keys[]");
      return Response.json({ data: [{ id: `price_${key}` }] });
    }
    if (url.endsWith("/v1/checkout/sessions")) {
      const id = `cs_test_${rand()}`;
      sessionsCreated.push(id);
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    return Response.json({ error: { type: "invalid_request_error" } }, { status: 404 });
  });
});
afterAll(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------
// Helpers

async function contextOf(user: SignedInUser): Promise<TenantContext> {
  const m = (await currentMembership(env.AUTH_DB, user.userId, user.orgId))!;
  return { orgId: user.orgId, userId: user.userId, role: m.role, tier: m.tier, database: m.database, requestId: crypto.randomUUID() };
}

/** Re-reads the company's plan from Neon into its usage object, as an expired copy would be. */
async function refreshPlan(user: SignedInUser): Promise<void> {
  await companyUsageFor(env, user.orgId).setPlan(await loadPlan(await contextOf(user)));
}

/** Puts a company on a plan with a subscription, as a completed checkout would have (owner SQL). */
async function subscribe(user: SignedInUser, planId: PlanId, lastEventAt = 0): Promise<string> {
  const sub = `sub_${rand()}`;
  await asSuperuser(async (client) => {
    await client.query(
      `insert into company_plan (org_id, plan_id, status, stripe_subscription_id, last_event_at) values ($1, $2, 'active', $3, $4)
       on conflict (org_id) do update set plan_id = excluded.plan_id, status = 'active', stripe_subscription_id = excluded.stripe_subscription_id, last_event_at = excluded.last_event_at`,
      [user.orgId, planId, sub, lastEventAt],
    );
    await client.query("insert into billing_lookup (kind, stripe_id, org_id) values ('subscription', $1, $2)", [sub, user.orgId]);
  });
  await refreshPlan(user);
  return sub;
}

/** A new admin of a new company, on the plan given (no subscription). */
async function newCompany(name: string, planId: PlanId): Promise<SignedInUser> {
  const user = await signUpAndConnect(name);
  await asSuperuser((client) => client.query("insert into company_plan (org_id, plan_id, status) values ($1, $2, 'active')", [user.orgId, planId]));
  await refreshPlan(user);
  return user;
}

const myPlan = async (user: SignedInUser) => (await callTool<MyPlan>("get_my_plan", {}, asUser(user))).structuredContent!;

const planRow = (orgId: string) =>
  asSuperuser(async (client) => (await client.query("select plan_id, status, last_event_at::int from company_plan where org_id = $1", [orgId])).rows[0] as { plan_id: string; status: string; last_event_at: number } | undefined);

let clock = Math.floor(Date.now() / 1000) - 3600;
/** Event `created` times, strictly increasing unless a test says otherwise. */
const later = () => ++clock;

function checkoutCompleted(sessionId: string, opts: { created?: number; sub?: string; metadataOrg?: string } = {}) {
  return {
    id: `evt_${rand()}`,
    object: "event",
    type: "checkout.session.completed",
    created: opts.created ?? later(),
    livemode: false,
    data: {
      object: {
        id: sessionId,
        object: "checkout.session",
        customer: `cus_${rand().slice(0, 14)}`,
        subscription: opts.sub ?? `sub_${rand()}`,
        // What an attacker controls. The server must ignore both.
        client_reference_id: opts.metadataOrg ?? null,
        metadata: opts.metadataOrg ? { org_id: opts.metadataOrg } : {},
      },
    },
  };
}

function subscriptionEvent(type: "customer.subscription.updated" | "customer.subscription.deleted", sub: string, lookupKey: string, created: number, status = "active") {
  return {
    id: `evt_${rand()}`,
    object: "event",
    type,
    created,
    livemode: false,
    data: { object: { id: sub, object: "subscription", customer: "cus_test", status: type.endsWith("deleted") ? "canceled" : status, items: { data: [{ price: { lookup_key: lookupKey } }] } } },
  };
}

async function deliver(event: unknown, signature?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const response = await exports.default.fetch(
    new Request("http://example.com/billing/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signature ?? `t=${t},v1=${await signPayload(WEBHOOK_SECRET, t, body)}` },
      body,
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** An admin's upgrade through the plain-link fallback; returns the Checkout session id. */
async function upgrade(user: SignedInUser, plan: "pro" | "team"): Promise<string> {
  const result = await callTool<{ checkout_url: string }>("upgrade_plan", { plan }, asUser(user));
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent!.checkout_url.split("/").at(-1)!;
}

// ---------------------------------------------------------------------------

describe("the plan check on every call", () => {
  it("counts each call against the company's month, but never get_my_plan", async () => {
    const user = await newCompany("Una Usage", "free");
    const before = await myPlan(user);
    expect(before.plan).toMatchObject({ plan_id: "free", monthly_units: 300 });
    expect((await myPlan(user)).usage.used).toBe(before.usage.used);
    await callTool("list_my_companies", {}, asUser(user));
    expect((await myPlan(user)).usage.used).toBe(before.usage.used + 1);
  });

  it("refuses purchasing on the free plan, before doing anything", async () => {
    const user = await newCompany("Fay Free", "free");
    await seedCompany(user.orgId);
    const raised = await callTool("create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 12 }] }, asUser(user));
    expect(raised.isError).toBe(true);
    expect(raised.content[0]!.text).toContain("doesn't include purchase orders");
    expect(raised.content[0]!.text).toContain("upgrade_plan");
    expect((await callTool("open_reorder_form", {}, asUser(user))).content[0]!.text).toContain("doesn't include purchase orders");
    const orders = await asSuperuser(async (c) => (await c.query("select count(*)::int as n from purchase_orders where org_id = $1", [user.orgId])).rows[0].n);
    expect(orders).toBe(2); // only the two sample orders
    // Stock tracking is free: reads and movements still work.
    expect((await callTool("list_products", {}, asUser(user))).isError).toBeFalsy();
    expect((await callTool("record_stock_movement", { product: "OIL-1L", kind: "sale", quantity: 1 }, asUser(user))).isError).toBeFalsy();
  });

  it("charges a purchase order 10 units on Pro, without a cost question (under 5% of the month)", async () => {
    const user = await newCompany("Pia Pro", "pro");
    await seedCompany(user.orgId);
    type Reply = { resultType?: string; structuredContent?: { po_number?: string } };
    const raised = await callToolWithElicitation<Reply>("create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 12 }] }, undefined, asUser(user));
    expect(raised.result!.resultType).not.toBe("input_required");
    expect(raised.result!.structuredContent!.po_number).toMatch(/^PO-/);
    expect((await myPlan(user)).usage.used).toBe(10);
  });

  it("lets twenty calls at once take exactly what is left, and no more", async () => {
    // The counter on its own: 20 at once against a limit of 10.
    const counter = companyUsageFor(env, `org-race-${rand()}`);
    const decisions = await Promise.all(Array.from({ length: 20 }, () => counter.take(1, 10)));
    expect(decisions.filter((d) => d.allowed)).toHaveLength(10);
    expect((await counter.usage()).used).toBe(10);

    // Through /mcp: a free company with 5 units left fires 20 calls at once.
    const user = await newCompany("Rex Race", "free");
    await companyUsageFor(env, user.orgId).take(295, 300);
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool("list_my_companies", {}, asUser(user))));
    expect(results.filter((r) => !r.isError)).toHaveLength(5);
    const refused = results.filter((r) => r.isError);
    expect(refused).toHaveLength(15);
    for (const r of refused) expect(r.content[0]!.text).toContain("Monthly limit reached");
    expect(refused[0]!.content[0]!.text).toMatch(/resets on \d{4}-\d{2}-01/);
    expect(refused[0]!.content[0]!.text).toContain("/billing/plans");

    // At the limit, the plan can still be read.
    const plan = await myPlan(user);
    expect(plan.usage).toMatchObject({ used: 300, remaining: 0, limit: 300 });
  });

  it("never counts one company's usage against another's (tenant isolation)", async () => {
    const full = await newCompany("Ful Full", "free");
    const other = await newCompany("Ota Other", "free");
    await companyUsageFor(env, full.orgId).take(300, 300);
    expect((await callTool("list_my_companies", {}, asUser(full))).content[0]!.text).toContain("Monthly limit reached");
    expect((await callTool("list_my_companies", {}, asUser(other))).isError).toBeFalsy();
    expect((await myPlan(other)).usage.used).toBe(1);
    // A member's calls count against their own company, never another's.
    const member = await joinAsMember(other, "Mae Member");
    await callTool("list_my_companies", {}, asUser(member));
    expect((await myPlan(other)).usage.used).toBeGreaterThan(1);
    expect((await myPlan(full)).usage.used).toBe(300);
  });
});

describe("upgrading", () => {
  it("refuses a member who isn't an owner or admin, without calling Stripe or recording anything", async () => {
    const member = await joinAsMember(carol.user, "Moe Member");
    const before = sessionsCreated.length;
    const result = await callTool("upgrade_plan", { plan: "pro" }, asUser(member));
    expect(result.content[0]!.text).toContain("Forbidden (403)");
    expect(sessionsCreated.length).toBe(before);
    const rows = await asSuperuser(async (client) => (await client.query("select count(*)::int as n from checkout_session where org_id = $1", [carol.user.orgId])).rows[0].n);
    expect(rows).toBe(0);
  });

  it("gives an admin a Stripe Checkout link, recorded against their own company", async () => {
    const session = await upgrade(alice.user, "pro");
    expect(session).toMatch(/^cs_test_/);
    const row = await asSuperuser(async (client) => (await client.query("select org_id, plan_id, created_by from checkout_session where session_id = $1", [session])).rows[0]);
    expect(row).toEqual({ org_id: alice.user.orgId, plan_id: "pro", created_by: alice.user.userId });
    // Nothing changes until Stripe says so.
    expect(await planRow(alice.user.orgId)).toBeUndefined();
  });

  it("opens Checkout as a URL-mode elicitation, and the retry doesn't open a second one", async () => {
    const user = await newCompany("Uri Url", "free");
    type Reply = { resultType?: string; inputRequests?: Record<string, { method: string; params: { mode?: string; url?: string; message: string } }>; requestState?: string; content?: Array<{ text: string }> };
    const meta = { "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } } };
    const first = await rpc<Reply>("tools/call", { name: "upgrade_plan", arguments: { plan: "team" }, _meta: meta }, "upgrade_plan", asUser(user));
    expect(first.result!.resultType).toBe("input_required");
    const checkout = first.result!.inputRequests!.checkout!;
    expect(checkout.method).toBe("elicitation/create");
    expect(checkout.params.mode).toBe("url");
    expect(checkout.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(JSON.stringify(checkout.params)).not.toMatch(/requestedSchema|card number/i);

    const created = sessionsCreated.length;
    const retry = await rpc<Reply>(
      "tools/call",
      { name: "upgrade_plan", arguments: { plan: "team" }, inputResponses: { checkout: { action: "accept" } }, requestState: first.result!.requestState, _meta: meta },
      "upgrade_plan",
      asUser(user),
    );
    expect(retry.result!.content![0]!.text).toContain("Stripe Checkout was opened");
    expect(sessionsCreated.length).toBe(created);
    expect((await myPlan(user)).plan.plan_id).toBe("free");
  });
});

describe("the Stripe webhook", () => {
  it("refuses a missing or wrong signature, a replayed old one, and a live-mode event", async () => {
    const event = checkoutCompleted(`cs_test_${rand()}`);
    expect((await deliver(event, "t=1,v1=00")).status).toBe(400);
    expect((await deliver(event, `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`)).status).toBe(400);
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect((await deliver(event, `t=${old},v1=${await signPayload(WEBHOOK_SECRET, old, JSON.stringify(event))}`)).status).toBe(400);
    expect((await deliver({ ...event, livemode: true })).status).toBe(400);
    // Signed and well formed, but no company recorded this session: ignored.
    expect(await deliver(event)).toMatchObject({ status: 200, body: { ignored: expect.any(String) } });
  });

  it("applies a session recorded against A to A only, even when its metadata names B", async () => {
    const session = await upgrade(alice.user, "pro");
    const result = await deliver(checkoutCompleted(session, { metadataOrg: carol.user.orgId }));
    expect(result).toMatchObject({ status: 200, body: { result: "applied" } });
    expect(await planRow(alice.user.orgId)).toMatchObject({ plan_id: "pro", status: "active" });
    expect(await planRow(carol.user.orgId)).toBeUndefined();
    expect((await myPlan(alice.user)).plan.plan_id).toBe("pro");
    expect((await myPlan(carol.user)).plan).toMatchObject({ plan_id: "team" }); // the tests' default, unchanged
  });

  it("changes the plan once when the same event arrives twice", async () => {
    const user = await newCompany("Dee Dup", "free");
    const session = await upgrade(user, "pro");
    const event = checkoutCompleted(session);
    expect((await deliver(event)).body.result).toBe("applied");
    const first = await planRow(user.orgId);
    expect((await deliver(event)).body.result).toBe("duplicate");
    expect(await planRow(user.orgId)).toEqual(first);
    const events = await asSuperuser(async (client) => (await client.query("select count(*)::int as n from stripe_event where event_id = $1", [event.id])).rows[0].n);
    expect(events).toBe(1);
  });

  it("doesn't let an older event that arrives late undo a newer one", async () => {
    const user = await newCompany("Ola Order", "free");
    const session = await upgrade(user, "pro");
    const sub = `sub_${rand()}`;
    expect((await deliver(checkoutCompleted(session, { sub }))).body.result).toBe("applied");
    const newer = later() + 100;
    expect((await deliver(subscriptionEvent("customer.subscription.updated", sub, "inventory_team_monthly", newer))).body.result).toBe("applied");
    expect((await deliver(subscriptionEvent("customer.subscription.updated", sub, "inventory_pro_monthly", newer - 50))).body.result).toBe("stale");
    expect(await planRow(user.orgId)).toMatchObject({ plan_id: "team", last_event_at: newer });
    // The newest event wins: a cancellation puts the company on free.
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", sub, "inventory_team_monthly", newer + 1))).body.result).toBe("applied");
    expect((await myPlan(user)).plan).toMatchObject({ plan_id: "free", status: "canceled" });
  });

  it("ignores an event for a subscription that isn't the company's current one", async () => {
    const user = await newCompany("Iggy Ignore", "free");
    await subscribe(user, "pro");
    const stranger = `sub_${rand()}`;
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", stranger, "inventory_pro_monthly", later()))).body).toMatchObject({ ignored: expect.any(String) });
    expect((await myPlan(user)).plan.plan_id).toBe("pro");
  });
});

describe("a cancellation stops waiting work at its next run-time check", () => {
  it("never sends a purchase order approved after the plan ended", async () => {
    const sub = await subscribe(carol.user, "pro", 1);
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const raised = await callTool<{ po_number: string }>("create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 24 }] }, asUser(carol.user));
      expect(raised.isError, raised.content[0]?.text).toBeFalsy();
      const number = raised.structuredContent!.po_number;
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });

      // The subscription ends while the order waits for a manager.
      expect((await deliver(subscriptionEvent("customer.subscription.deleted", sub, "inventory_pro_monthly", later()))).body.result).toBe("applied");
      // Deciding is still allowed (it isn't a paid call), but the run re-checks the plan before sending.
      expect((await callConfirmedTool("decide_purchase_order", { po_number: number, decision: "approve" }, asUser(carol.user))).isError).toBeFalsy();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: number, end: "rejected" });
      const card = await callTool<{ status: string; reason: string; sent_at: string | null }>("get_purchase_order", { po_number: number }, asUser(carol.user));
      expect(card.structuredContent).toMatchObject({ status: "rejected", sent_at: null, reason: expect.stringContaining("no longer includes purchasing") });
    } finally {
      await runs.dispose();
    }
  });
});

describe("the public billing pages", () => {
  it("lists the plans from the database, with no script and no payment form", async () => {
    const page = await exports.default.fetch(new Request("http://example.com/billing/plans"));
    expect(page.status).toBe(200);
    const html = await page.text();
    for (const text of ["Free", "Pro", "Team", "$29.00 a month", "$79.00 a month", "4,000", "20,000"]) expect(html).toContain(text);
    expect(html).not.toMatch(/<script|<form|card number/i);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    for (const path of ["/privacy", "/terms", "/billing/done?result=success", "/billing/done?result=cancel"]) {
      expect((await exports.default.fetch(new Request(`http://example.com${path}`))).status).toBe(200);
    }
  });
});
