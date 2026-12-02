// Step 15: MCP Events extension. Queue consumer ko hum seedha chalate hain (processEventMessage), aur webhooks ke
// liye ek nakli fetch jo har POST yaad rakhta hai. Covers: events/list, duplicate delivery ek hi event, poll cursor,
// list_recent_events, webhook sirf apni company ko (signed), threshold event mahine mein ek dafa, aur hataya gaya
// member kuch nahi paata.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EVENT_NAMES, handleEventRequest, orderCreatedEvent, processEventMessage, signWebhook, subscribeWebhook, validCallbackUrl, type FetchFn } from "../src/events";
import type { TenantContext } from "../src/tenant";
import { asOwner, deleteCompanyData, mcp, orgOf, seedOneSale, signUpAndConnect, tool } from "./helpers";

type Co = { token: string; org: string; userId: string; ctx: TenantContext };
let a: Co;
let b: Co;

const ctxOf = (orgId: string, userId: string): TenantContext =>
  Object.freeze({ orgId, userId, role: "owner" as const, tier: "shared" as const, databaseBinding: null, requestId: `req-${crypto.randomUUID()}` });

/** Nakli webhook receiver: har POST yaad, aur verification challenge wapas bhejta hai. */
type Post = { url: string; headers: Record<string, string>; body: any };
function fakeFetch() {
  const posts: Post[] = [];
  const fn: FetchFn = async (url, init) => {
    const body = JSON.parse(String(init.body));
    posts.push({ url, headers: init.headers as Record<string, string>, body });
    return body.type === "verification" ? new Response(body.challenge) : new Response(null, { status: 204 });
  };
  return { fn, posts };
}

const secret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
const message = (co: Co, orderNo: string, orderDate = "2026-11-15") => ({
  envelope: { orgId: co.org, userId: co.userId, requestId: `req-${crypto.randomUUID()}` },
  event: orderCreatedEvent({ orderNo, orderDate, customer: "Event Customer", total: 1000, items: [{}] }),
});
const countEvents = (orgId: string, eventId: string) =>
  asOwner(async (db) => (await db.query(`SELECT count(*)::int AS n FROM events WHERE org_id = $1 AND event_id = $2`, [orgId, eventId])).rows[0].n as number);

async function company(name: string): Promise<Co> {
  const u = await signUpAndConnect(name);
  const org = await orgOf(u.userId);
  return { token: u.token, userId: u.userId, org, ctx: ctxOf(org, u.userId) };
}

beforeAll(async () => {
  a = await company("EventsA");
  b = await company("EventsB");
  await seedOneSale(a.org, "shared", "Events A Customer"); // 2026-11-01, total 1000
  await seedOneSale(b.org, "shared", "Events B Customer");
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(a.org);
  await deleteCompanyData(b.org);
}, 60_000);

describe("step 15: events", () => {
  it("advertises the two event types through events/list", async () => {
    const { body } = await mcp(a.token, "events/list");
    expect(body.result.events.map((e: { name: string }) => e.name)).toEqual(EVENT_NAMES);
  });

  it("stores an event only once when the queue delivers it twice", async () => {
    const msg = message(a, "EV-1");
    const { fn } = fakeFetch();
    expect(await processEventMessage(env.AUTH_DB, msg, { deliver: false, fetchFn: fn })).toBe("ack");
    expect(await processEventMessage(env.AUTH_DB, msg, { deliver: false, fetchFn: fn })).toBe("ack");
    expect(await countEvents(a.org, msg.event.eventId)).toBe(1);
  });

  it("list_recent_events shows a company only its own events", async () => {
    const mine = await tool(a.token, "list_recent_events", {});
    expect(mine.structuredContent.events.map((e: { eventId: string }) => e.eventId)).toContain("order.created:EV-1");
    const theirs = await tool(b.token, "list_recent_events", {});
    expect(theirs.structuredContent.events).toEqual([]);
  });

  it("events/poll: cursor null starts from now, then returns only new events of the caller's company", async () => {
    const { body: start } = await mcp(a.token, "events/poll", { name: "order.created", cursor: null });
    expect(start.result.events).toEqual([]);
    const { body: startB } = await mcp(b.token, "events/poll", { name: "order.created", cursor: null });

    await processEventMessage(env.AUTH_DB, message(a, "EV-2"), { deliver: false, fetchFn: fakeFetch().fn });

    const { body: next } = await mcp(a.token, "events/poll", { name: "order.created", cursor: start.result.cursor });
    expect(next.result.events.map((e: { eventId: string }) => e.eventId)).toEqual(["order.created:EV-2"]);
    const { body: otherCo } = await mcp(b.token, "events/poll", { name: "order.created", cursor: startB.result.cursor });
    expect(otherCo.result.events).toEqual([]);

    const { body: bad } = await mcp(a.token, "events/poll", { name: "order.created", cursor: "nonsense" });
    expect(bad.error.code).toBe(-32602);
  });

  it("refuses callback URLs that point inside the network", () => {
    for (const u of ["http://hooks.example.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://intranet/x", "https://svc.internal/x"]) expect(validCallbackUrl(u), u).toBe(false);
    expect(validCallbackUrl("https://hooks.example.com/x")).toBe(true);
  });

  it("delivers a signed webhook only to subscribers in the same company, with the same webhook-id on a retry", async () => {
    const sub = fakeFetch();
    const sa = secret();
    const ra = await subscribeWebhook(a.ctx, { name: "order.created", delivery: { url: "https://hooks.example.com/a", secret: sa } }, sub.fn);
    const rb = await subscribeWebhook(b.ctx, { name: "order.created", delivery: { url: "https://hooks.example.com/b", secret: secret() } }, sub.fn);
    expect(ra.ok && rb.ok).toBe(true);
    expect(sub.posts.filter((p) => p.body.type === "verification")).toHaveLength(2);

    const hooks = fakeFetch();
    const msg = message(a, "EV-3");
    await processEventMessage(env.AUTH_DB, msg, { deliver: true, fetchFn: hooks.fn });
    await processEventMessage(env.AUTH_DB, msg, { deliver: true, fetchFn: hooks.fn }); // queue ne dobara diya

    const toA = hooks.posts.filter((p) => p.body.eventId === "order.created:EV-3");
    expect(toA.map((p) => p.url)).toEqual(["https://hooks.example.com/a", "https://hooks.example.com/a"]);
    expect(hooks.posts.some((p) => p.url.endsWith("/b"))).toBe(false);
    // Receiver duplicate isi id se pehchanta hai.
    expect(toA[0].headers["webhook-id"]).toBe(toA[1].headers["webhook-id"]);
    // Signature asli hai (receiver ka secret hi bana sakta hai).
    const h = toA[0].headers;
    expect(h["webhook-signature"]).toBe(await signWebhook(sa, h["webhook-id"], Number(h["webhook-timestamp"]), JSON.stringify(toA[0].body)));
    expect(await countEvents(a.org, "order.created:EV-3")).toBe(1);
  });

  it("sends sales.threshold_reached once per month, not on every later order", async () => {
    const set = await tool(a.token, "update_company_settings", { sales_threshold: 500 });
    expect(set.isError).toBeFalsy();
    await subscribeWebhook(a.ctx, { name: "sales.threshold_reached", delivery: { url: "https://hooks.example.com/a", secret: secret() } }, fakeFetch().fn);

    const hooks = fakeFetch();
    await processEventMessage(env.AUTH_DB, message(a, "EV-4"), { deliver: true, fetchFn: hooks.fn });
    await processEventMessage(env.AUTH_DB, message(a, "EV-5"), { deliver: true, fetchFn: hooks.fn });
    const reached = hooks.posts.filter((p) => p.body.name === "sales.threshold_reached");
    expect(reached).toHaveLength(1);
    expect(reached[0].body.data).toMatchObject({ month: "2026-11", threshold: 500, currency: "PKR" });
    expect(await countEvents(a.org, "sales.threshold_reached:2026-11:500")).toBe(1);
    // Company B ka threshold 0 (koi nahi) hai, aur use A ka event nahi milta.
    expect((await tool(b.token, "list_recent_events", { name: "sales.threshold_reached" })).structuredContent.events).toEqual([]);
  });

  it("push delivery is refused with Unsupported, and an unknown event name with NotFound", async () => {
    const res = await handleEventRequest({ jsonrpc: "2.0", id: 1, method: "events/stream", params: {} }, a.ctx, fakeFetch().fn);
    expect(((await res!.json()) as any).error.code).toBe(-32026);
    const { body } = await mcp(a.token, "events/poll", { name: "order.deleted", cursor: null });
    expect(body.error.code).toBe(-32023);
  });

  it("a member removed from the company gets nothing, and their subscriptions are dropped", async () => {
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(a.userId, a.org).run();
    const hooks = fakeFetch();
    await processEventMessage(env.AUTH_DB, message(a, "EV-6"), { deliver: true, fetchFn: hooks.fn });
    expect(hooks.posts).toEqual([]);
    expect(await countEvents(a.org, "order.created:EV-6")).toBe(1); // event phir bhi history mein
  });
});
