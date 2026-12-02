// Step 20: billing ke attack tests. Har test ek tareeqa hai jis se koi billing ko dhoka de sakta tha:
// ghalat company, ghalat shakhs, dobara ya der se aaye events, ek saath bohat si calls, aur cancel ke baad bhi chalta kaam.
// Asli Stripe tak koi call nahi: Stripe API fetch mock hai, aur webhooks hum khud test secret se sign karte hain.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { backgroundStopReason, currentPeriod, signStripePayload } from "../src/billing";
import { forTenant } from "../src/db";
import { parseCsvLine, processImportMessage, recordImport } from "../src/imports";
import { meterFor } from "../src/meter";
import { asOwner, B, deleteCompanyData, META, orgOf, setPlan, signUpAndConnect, tool } from "./helpers";

type Co = { token: string; org: string; userId: string; email: string };
let a: Co;
let b: Co;
let rpcId = 50_000;
const SECRET = "whsec_vitest_only_0123456789";
const URL_META = { ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {}, form: {} } } };
const FORM_META = { ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const setRole = (userId: string, role: string) => env.AUTH_DB.prepare(`UPDATE member SET role = ? WHERE userId = ?`).bind(role, userId).run();

async function rpc(token: string, params: Record<string, unknown>, meta: Record<string, unknown> = META) {
  const res = await exports.default.fetch(`${B}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": String(params.name ?? ""),
      host: new URL(B).host,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { ...params, _meta: meta } }),
  });
  return (await res.json()) as any;
}

/** Stripe jaisa signed webhook. */
async function webhook(event: Record<string, unknown>, secret = SECRET) {
  const body = JSON.stringify(event);
  const sig = await signStripePayload(body, secret, Math.floor(Date.now() / 1000));
  const res = await exports.default.fetch(`${B}/billing/webhook`, { method: "POST", headers: { "stripe-signature": sig, "content-type": "application/json" }, body });
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as { outcome: string }) : await res.text() };
}
const evt = () => `evt_${crypto.randomUUID().replace(/-/g, "")}`;
const checkoutCompleted = (sessionId: string, created: number, extra: Record<string, unknown> = {}) => ({
  id: evt(),
  type: "checkout.session.completed",
  created,
  data: { object: { id: sessionId, object: "checkout.session", status: "complete", customer: `cus_${sessionId}`, subscription: `sub_${sessionId}`, ...extra } },
});
const subscriptionEvent = (type: string, subId: string, created: number, status: string, lookup?: string) => ({
  id: evt(),
  type,
  created,
  data: { object: { id: subId, object: "subscription", status, items: { data: lookup ? [{ price: { lookup_key: lookup } }] : [] } } },
});
const planOf = async (org: string) =>
  asOwner(async (db) => (await db.query<{ plan_id: string; status: string }>(`SELECT plan_id, status FROM company_billing WHERE org_id = $1`, [org])).rows[0]);
/** Session jo server ne is company ke liye banaya hota (createCheckout yahi likhta hai). */
const recordSession = (org: string, sessionId: string, plan = "pro", by = "test") =>
  asOwner((db) => db.query(`INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)`, [org, sessionId, plan, by]));
const cleanupBilling = (org: string) =>
  asOwner(async (db) => {
    for (const t of ["stripe_events", "checkout_sessions", "company_billing"]) await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
  });

beforeAll(async () => {
  for (const name of ["BillA", "BillB"]) {
    const u = await signUpAndConnect(name);
    const co = { ...u, org: await orgOf(u.userId) };
    if (name === "BillA") a = co;
    else b = co;
  }
}, 120_000);
afterAll(async () => {
  for (const co of [a, b]) {
    await deleteCompanyData(co.org);
    await cleanupBilling(co.org);
  }
}, 60_000);

describe("step 20: plan check on every call", () => {
  it("get_my_plan shows plan and usage, and gives admins an upgrade link outside the chat", async () => {
    await setPlan(a.org, "free");
    const r = await tool(a.token, "get_my_plan", {});
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ plan: "free", limit: 300, isAdmin: true, background: false });
    expect(r.structuredContent.upgrades.map((u: { planId: string }) => u.planId)).toEqual(["pro", "team"]);
    expect(r.structuredContent.upgrades[0].url).toContain(`${B}/billing/checkout?t=`);
    // Widget ka resource: plan aur upgrade link, lekin koi checkout form nahi.
    const list = await rpc(a.token, { name: "get_my_plan", arguments: {} });
    expect(list.result.structuredContent.plans).toHaveLength(3);
  });

  it("a free company can't start background work; the message says how to upgrade", async () => {
    await setPlan(a.org, "free");
    const r = await tool(a.token, "bulk_import_orders", { csv: "customer,order_date,product,quantity\nX,2026-11-01,Y,1" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Pro and Team plans/);
    expect(r.content[0].text).toMatch(/upgrade_plan/);
  });

  it("twenty calls at once can't go past the limit (the meter counts them one at a time)", async () => {
    await setPlan(b.org, "free");
    const period = currentPeriod();
    const meter = meterFor(b.org);
    const start = (await meter.usage(b.org, period)).used;
    expect((await meter.consume(b.org, period, 290 - start)).ok).toBe(true); // 290 of 300 used
    const results = await Promise.all(Array.from({ length: 20 }, () => tool(b.token, "get_company_settings", {})));
    const allowed = results.filter((r) => !r.isError).length;
    const limited = results.filter((r) => r.isError && /Monthly limit reached/.test(r.content[0].text)).length;
    expect(allowed).toBe(10);
    expect(limited).toBe(10);
    expect((await meter.usage(b.org, period)).used).toBe(300);
    // Billing ke tools limit par bhi chalte hain, taake user upgrade kar sake.
    expect((await tool(b.token, "get_my_plan", {})).structuredContent).toMatchObject({ used: 300, remaining: 0 });
    // Ek company ki usage doosri par asar nahi karti.
    expect((await meterFor(a.org).usage(a.org, period)).used).toBeLessThan(300);
  }, 120_000);

  it("a year-long report on Pro asks first how much of the plan it uses (form elicitation)", async () => {
    await setPlan(a.org, "pro");
    const first = await rpc(a.token, { name: "start_sales_report", arguments: { year: 2025 } }, FORM_META);
    expect(first.result.resultType).toBe("input_required");
    const req = first.result.inputRequests.cost;
    expect(req.params.mode).toBe("form");
    expect(req.params.message).toMatch(/uses 300 of your company's 5000 monthly tool calls \(6%\)/);
    // Mana kiya: kuch nahi chala, kuch nahi gina.
    const before = (await meterFor(a.org).usage(a.org, currentPeriod())).used;
    const no = await rpc(a.token, { name: "start_sales_report", arguments: { year: 2025 }, requestState: first.result.requestState, inputResponses: { cost: { action: "decline" } } }, FORM_META);
    expect(no.result.isError).toBe(true);
    expect((await meterFor(a.org).usage(a.org, currentPeriod())).used).toBe(before);
    // Doosri company ka sealed state is company mein nahi chalta.
    const stolen = await rpc(b.token, { name: "start_sales_report", arguments: { year: 2025 }, requestState: first.result.requestState, inputResponses: { cost: { action: "accept", content: { confirm: true } } } }, FORM_META);
    expect(stolen.result.isError).toBe(true);
    // Haan: ab chalta hai aur 300 ginta hai.
    const yes = await rpc(a.token, { name: "start_sales_report", arguments: { year: 2025 }, requestState: first.result.requestState, inputResponses: { cost: { action: "accept", content: { confirm: true } } } }, FORM_META);
    expect(yes.result.isError).toBeFalsy();
    expect((await meterFor(a.org).usage(a.org, currentPeriod())).used).toBe(before + 300);
    // Bina elicitation ke client: wahi baat text mein, confirmation_token ke saath.
    const fallback = await tool(a.token, "start_sales_report", { year: 2024 });
    expect(fallback.content[0].text).toMatch(/confirmation_token: "/);
  }, 60_000);
});

describe("step 20: upgrades", () => {
  it("a member who isn't an admin can't upgrade the company", async () => {
    await setRole(a.userId, "member");
    try {
      const r = await tool(a.token, "upgrade_plan", { plan: "pro" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/403 Forbidden/);
    } finally {
      await setRole(a.userId, "admin");
    }
  });

  it("upgrade_plan opens Stripe Checkout through a URL-mode elicitation, and the plan waits for the webhook", async () => {
    await setPlan(a.org, "free");
    const first = await rpc(a.token, { name: "upgrade_plan", arguments: { plan: "pro" } }, URL_META);
    expect(first.result.resultType).toBe("input_required");
    const req = first.result.inputRequests.checkout;
    expect(req).toMatchObject({ method: "elicitation/create", params: { mode: "url" } });
    expect(req.params.url).toContain(`${B}/billing/checkout?t=`);
    expect(req.params.message).toMatch(/never in this chat/);
    const done = await rpc(a.token, { name: "upgrade_plan", arguments: { plan: "pro" }, requestState: first.result.requestState, inputResponses: { checkout: { action: "accept" } } }, URL_META);
    expect(done.result.content[0].text).toMatch(/only when Stripe confirms/);
    expect((await planOf(a.org)).plan_id).toBe("free"); // "maine pay kar diya" se plan nahi badalta
    // Bina URL elicitation: wahi link text mein.
    const plain = await tool(a.token, "upgrade_plan", { plan: "team" });
    expect(plain.content[0].text).toContain("/billing/checkout?t=");
  });

  it("the checkout link creates the Stripe session for the signed-in company and records it", async () => {
    await setPlan(a.org, "free");
    const link = (await tool(a.token, "get_my_plan", {})).structuredContent.upgrades[0].url as string;
    const realFetch = globalThis.fetch;
    const sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://api.stripe.com/v1/prices")) return Response.json({ data: [{ id: "price_test_pro" }] });
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions")) {
        expect(String(init?.body)).toContain("line_items%5B0%5D%5Bprice%5D=price_test_pro");
        return Response.json({ id: sessionId, url: "https://checkout.stripe.com/c/pay/test" });
      }
      return realFetch(input, init);
    });
    try {
      const res = await exports.default.fetch(link, { redirect: "manual" });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/test");
    } finally {
      spy.mockRestore();
    }
    const row = await asOwner(async (db) => (await db.query(`SELECT org_id, plan_id, created_by FROM checkout_sessions WHERE session_id = $1`, [sessionId])).rows[0]);
    expect(row).toEqual({ org_id: a.org, plan_id: "pro", created_by: a.userId });
    // Ek demoted admin ka purana link kaam nahi karta.
    await setRole(a.userId, "member");
    try {
      expect((await exports.default.fetch(link, { redirect: "manual" })).status).toBe(403);
    } finally {
      await setRole(a.userId, "admin");
    }
    // Badla hua link: mana.
    expect((await exports.default.fetch(link.replace(/.$/, (c) => (c === "A" ? "B" : "A")), { redirect: "manual" })).status).toBe(400);
  });
});

describe("step 20: the webhook can't be tricked", () => {
  it("refuses a webhook without a valid Stripe signature", async () => {
    const r = await webhook(checkoutCompleted("cs_test_nosig", Math.floor(Date.now() / 1000)), "whsec_wrong_secret");
    expect(r.status).toBe(400);
  });

  it("a session recorded for company A can't change company B, even when its metadata names B", async () => {
    await setPlan(a.org, "free");
    await setPlan(b.org, "free");
    const sid = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
    await recordSession(a.org, sid, "pro", a.userId);
    const r = await webhook(checkoutCompleted(sid, Math.floor(Date.now() / 1000), { client_reference_id: b.org, metadata: { org_id: b.org, plan_id: "team" } }));
    expect(r).toMatchObject({ status: 200, body: { outcome: "applied" } });
    expect((await planOf(a.org)).plan_id).toBe("pro"); // plan HAMARE record se: pro, metadata ka team nahi
    expect((await planOf(b.org)).plan_id).toBe("free");
    // Meter bhi foran naya plan jaanta hai.
    expect((await meterFor(a.org).getPlan(a.org))?.planId).toBe("pro");
    // Hamare record mein na ho to kuch nahi badalta.
    const forged = await webhook(checkoutCompleted("cs_test_forged_for_b", Math.floor(Date.now() / 1000), { client_reference_id: b.org }));
    expect(forged.body).toMatchObject({ outcome: "unknown_company" });
    expect((await planOf(b.org)).plan_id).toBe("free");
  });

  it("the same event delivered twice changes the plan once, and an older event can't undo a newer one", async () => {
    const t = Math.floor(Date.now() / 1000);
    const sid = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
    await setPlan(b.org, "free", { lastEventAt: t - 100 });
    await recordSession(b.org, sid, "pro", b.userId);
    const paid = checkoutCompleted(sid, t - 50);
    expect((await webhook(paid)).body).toMatchObject({ outcome: "applied" });
    expect((await planOf(b.org)).plan_id).toBe("pro");
    // Subscription cancel (naya event).
    expect((await webhook(subscriptionEvent("customer.subscription.deleted", `sub_${sid}`, t, "canceled"))).body).toMatchObject({ outcome: "applied" });
    expect(await planOf(b.org)).toEqual({ plan_id: "free", status: "canceled" });
    // Pehla event dobara aaya: kuch nahi badla.
    expect((await webhook(paid)).body).toMatchObject({ outcome: "duplicate" });
    expect((await planOf(b.org)).plan_id).toBe("free");
    // Purana "active, team" event der se aaya: cancel ko nahi palatta.
    expect((await webhook(subscriptionEvent("customer.subscription.updated", `sub_${sid}`, t - 10, "active", "stockroom_team_monthly"))).body).toMatchObject({ outcome: "stale" });
    expect(await planOf(b.org)).toEqual({ plan_id: "free", status: "canceled" });
    const seen = await asOwner(async (db) => (await db.query(`SELECT count(*)::int AS n FROM stripe_events WHERE org_id = $1`, [b.org])).rows[0].n);
    expect(seen).toBe(3); // paid, deleted, stale wala (dekha gaya, lagaya nahi); duplicate dobara nahi likha
  }, 120_000); // poore suite ke load mein 4 webhooks ek ke baad ek: 60 second kabhi kam

  it("a subscription event for a subscription we don't know yet asks Stripe to retry later", async () => {
    const r = await webhook(subscriptionEvent("customer.subscription.updated", "sub_unknown_yet", Math.floor(Date.now() / 1000), "active"));
    expect(r.status).toBe(409);
  });
});

describe("step 20: a cancellation stops queued work", () => {
  it("an import queued on Team stops at its next run-time check once the subscription is cancelled", async () => {
    const t = Math.floor(Date.now() / 1000);
    await setPlan(a.org, "team", { subscription: `sub_cancel_${a.org}`, lastEventAt: t - 100 });
    const importId = crypto.randomUUID();
    await forTenant({ orgId: a.org, tier: "shared", databaseBinding: null }, (db) => recordImport(db, a.org, importId, a.userId, 1));
    expect(await backgroundStopReason(a.org)).toBeNull();
    // Kaam queue mein hai; is dauran subscription cancel.
    expect((await webhook(subscriptionEvent("customer.subscription.deleted", `sub_cancel_${a.org}`, t, "canceled"))).body).toMatchObject({ outcome: "applied" });
    const msg = {
      envelope: { orgId: a.org, userId: a.userId, requestId: `req-${crypto.randomUUID()}` },
      importId,
      rows: [{ rowNo: 1, fields: parseCsvLine("Someone,2026-11-01,Thing,1") }],
    };
    expect(await processImportMessage(env.AUTH_DB, msg, "2026-12-02")).toBe("ack");
    const imp = await asOwner(async (db) => (await db.query(`SELECT status, reason FROM imports WHERE org_id = $1 AND import_id = $2`, [a.org, importId])).rows[0]);
    expect(imp.status).toBe("refused");
    expect(imp.reason).toMatch(/plan is now Free \(subscription cancelled\)/);
  });
});
