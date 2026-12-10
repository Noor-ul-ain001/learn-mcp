import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlanId } from "../src/billing/plans";
import { loadPlan } from "../src/billing/store";
import { signPayload } from "../src/billing/stripe";
import { handleImportBatch } from "../src/imports/consumer";
import type { ImportMessage, ImportStatus } from "../src/imports/contracts";
import { createImport, importStatus } from "../src/imports/store";
import { companyUsageFor } from "../src/state/user-state-client";
import { currentMembership, type TenantContext } from "../src/tenant";
import type { MyPlan } from "../src/widgets/contracts";
import { signUpAndConnect, type SignedInUser } from "./auth-flow";
import { callConfirmedTool, callTool, callToolWithElicitation, rpc } from "./mcp-client";
import { asSuperuser } from "./pg";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// Step 20: billing can't be tricked. Every check the step's checklist names:
//   - a member who isn't an admin can't upgrade;
//   - a Checkout session recorded against company A can't change B's plan,
//     even when the event's metadata names B;
//   - the same event twice changes the plan once; an older event after a
//     newer one doesn't undo it;
//   - twenty calls at once can't pass the usage limit;
//   - a cancellation while an import or report waits stops it at its next
//     run-time check;
// plus the plan check on every call, the cost confirmation, URL-mode
// checkout, and per-company usage. Stripe itself is never called: fetch to
// api.stripe.com is stubbed below, and webhooks are signed here with the
// test secret from vitest.config.ts, exactly as Stripe signs them.

const WEBHOOK_SECRET = "whsec_test_only_for_tests_0000000000";
const QUEUE = "learn-mcp-step-20-order-imports";

let alice: Company, carol: Company, bob: Company;
const sessionsCreated: string[] = [];

const rand = () => crypto.randomUUID().replaceAll("-", "");

beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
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
async function subscribe(user: SignedInUser, database: string, planId: PlanId, lastEventAt = 0): Promise<string> {
  const sub = `sub_${rand()}`;
  await asSuperuser(async (client) => {
    await client.query(
      `insert into company_plan (org_id, plan_id, status, stripe_subscription_id, last_event_at) values ($1, $2, 'active', $3, $4)
       on conflict (org_id) do update set plan_id = excluded.plan_id, status = 'active', stripe_subscription_id = excluded.stripe_subscription_id, last_event_at = excluded.last_event_at`,
      [user.orgId, planId, sub, lastEventAt],
    );
    await client.query("insert into billing_lookup (kind, stripe_id, org_id) values ('subscription', $1, $2)", [sub, user.orgId]);
  }, database);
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

const planRow = (orgId: string, database = env.TEST_OWNER_DATABASE_URL) =>
  asSuperuser(async (client) => (await client.query("select plan_id, status, last_event_at::int from company_plan where org_id = $1", [orgId])).rows[0] as { plan_id: string; status: string; last_event_at: number } | undefined, database);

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

  it("refuses a paid feature on the free plan, before doing anything", async () => {
    const user = await newCompany("Fay Free", "free");
    const report = await callTool("start_sales_report", { year: 2025 }, asUser(user));
    expect(report.isError).toBe(true);
    expect(report.content[0]!.text).toContain("doesn't include year-end sales reports");
    expect(report.content[0]!.text).toContain("upgrade_plan");
    const imp = await callTool("bulk_import_orders", { csv: "order_date,customer,product,quantity\n2026-01-01,A,B,1" }, asUser(user));
    expect(imp.content[0]!.text).toContain("doesn't include bulk order imports");
  });

  it("asks first when one call uses 5% or more of the month (form elicitation, or the two-call fallback)", async () => {
    const user = await newCompany("Pia Pro", "pro");
    type Reply = { resultType?: string; inputRequests?: Record<string, { method: string; params: { message: string } }>; structuredContent?: { confirmation_required?: boolean } };
    const asked = await callToolWithElicitation<Reply>("start_sales_report", { year: 2025 }, undefined, asUser(user));
    expect(asked.result!.resultType).toBe("input_required");
    expect(asked.result!.inputRequests!.confirm!.params.message).toContain("150 of your Pro plan's 3000 monthly units (5%)");
    expect(asked.result!.inputRequests!.confirm!.params.message).not.toContain("can't be undone");

    const fallback = await callTool<{ confirmation_required: boolean }>("start_sales_report", { year: 2025 }, asUser(user));
    expect(fallback.structuredContent!.confirmation_required).toBe(true);
    // Neither the question nor the refusal spent any units.
    expect((await myPlan(user)).usage.used).toBe(0);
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

  it("finds a dedicated company's session in its own database", async () => {
    const session = await upgrade(bob.user, "pro");
    expect(await deliver(checkoutCompleted(session))).toMatchObject({ status: 200, body: { result: "applied" } });
    expect(await planRow(bob.user.orgId, env.TEST_ENTERPRISE_OWNER_DATABASE_URL)).toMatchObject({ plan_id: "pro" });
    expect(await planRow(bob.user.orgId)).toBeUndefined(); // nothing in the shared database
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
    expect((await deliver(subscriptionEvent("customer.subscription.updated", sub, "stockroom_team_monthly", newer))).body.result).toBe("applied");
    expect((await deliver(subscriptionEvent("customer.subscription.updated", sub, "stockroom_pro_monthly", newer - 50))).body.result).toBe("stale");
    expect(await planRow(user.orgId)).toMatchObject({ plan_id: "team", last_event_at: newer });
    // The newest event wins: a cancellation puts the company on free.
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", sub, "stockroom_team_monthly", newer + 1))).body.result).toBe("applied");
    expect((await myPlan(user)).plan).toMatchObject({ plan_id: "free", status: "canceled" });
  });

  it("ignores an event for a subscription that isn't the company's current one", async () => {
    const user = await newCompany("Iggy Ignore", "free");
    await subscribe(user, env.TEST_OWNER_DATABASE_URL, "pro");
    const stranger = `sub_${rand()}`;
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", stranger, "stockroom_pro_monthly", later()))).body).toMatchObject({ ignored: expect.any(String) });
    expect((await myPlan(user)).plan.plan_id).toBe("pro");
  });
});

describe("a cancellation stops queued work at its next run-time check", () => {
  it("stops an import waiting in the queue", async () => {
    const sub = await subscribe(carol.user, env.TEST_OWNER_DATABASE_URL, "pro", 1);
    const caller = await contextOf(carol.user);
    const importId = await createImport(caller, 1, "cancel test");
    const orders = async () => asSuperuser(async (client) => (await client.query("select count(*)::int as n from orders where org_id = $1", [carol.user.orgId])).rows[0].n);
    const before = await orders();

    // The subscription ends while the batch waits.
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", sub, "stockroom_pro_monthly", later()))).body.result).toBe("applied");

    const message: ImportMessage = {
      kind: "order-import-batch",
      tenant: { orgId: caller.orgId, userId: caller.userId, requestId: caller.requestId },
      importId,
      batch: 1,
      rows: [{ line: 2, order_date: "2026-03-01", customer: "Karachi Foods", product: "Cooking Oil 1L", quantity: "2" }],
    };
    let acked = false;
    await handleImportBatch(
      { queue: QUEUE, messages: [{ id: "m1", timestamp: new Date(), body: message, attempts: 1, ack: () => (acked = true), retry: () => {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>,
      env,
    );
    expect(acked).toBe(true);
    const status = (await importStatus(caller, importId)) as ImportStatus;
    expect(status.status).toBe("refused");
    expect(status.refused_reason).toContain("no longer includes bulk imports");
    expect(await orders()).toBe(before);
  });

  it("stops a report waiting for approval, instead of publishing it on a plan the company no longer has", async () => {
    const sub = await subscribe(alice.user, env.TEST_OWNER_DATABASE_URL, "pro", 1);
    const runs = await introspectWorkflow(env.SALES_REPORT);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      // Pro: a report is 5% of the month, so the user confirms first (two-call fallback).
      const started = await callConfirmedTool<{ report_id: string }>("start_sales_report", { year: 2025 }, asUser(alice.user));
      expect(started.isError, started.content[0]?.text).toBeFalsy();
      const id = started.structuredContent!.report_id;
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "save the report" });

      expect((await deliver(subscriptionEvent("customer.subscription.deleted", sub, "stockroom_pro_monthly", later()))).body.result).toBe("applied");
      // Approving is still allowed (it is not a paid call), but the publish step re-checks the plan.
      await callTool("approve_report", { report_id: id }, asUser(alice.user));
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ reportId: id, stage: "refused" });
      const status = await callTool<{ stage: string; reason: string }>("get_report_status", { report_id: id }, asUser(alice.user));
      expect(status.structuredContent).toMatchObject({ stage: "refused", reason: expect.stringContaining("no longer includes sales reports") });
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
    for (const text of ["Free", "Pro", "Team", "$19.00 a month", "3,000", "15,000"]) expect(html).toContain(text);
    expect(html).not.toMatch(/<script|<form|card number/i);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    for (const path of ["/privacy", "/terms", "/billing/done?result=success", "/billing/done?result=cancel"]) {
      expect((await exports.default.fetch(new Request(`http://example.com${path}`))).status).toBe(200);
    }
  });
});
