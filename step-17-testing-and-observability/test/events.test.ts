import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleEventsBatch } from "../src/events/consumer";
import { webhookIo } from "../src/events/webhook";
import { userStateFor } from "../src/state/user-state-client";
import type { SignedInUser } from "./auth-flow";
import { callTool, rpc } from "./mcp-client";
import { asSuperuser } from "./pg";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// Step 15: business events. The outbox, the Events extension (poll and
// webhook), the list_recent_events fallback, delivery through the queue,
// duplicates, and tenant isolation.

const EVENTS_META = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } } };
const QUEUE = "learn-mcp-step-17-events";

type Occurrence = { eventId: string; name: string; timestamp: string; data: Record<string, unknown>; cursor: string | null };
type PollResult = { resultType: string; events: Occurrence[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };

let alice: Company, carol: Company, bob: Company;
beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

const as = (u: SignedInUser) => asUser(u);
const events = <R>(method: string, params: Record<string, unknown>, u: SignedInUser) => rpc<R>(method, { ...params, _meta: EVENTS_META }, undefined, as(u));
const poll = (u: SignedInUser, name: string, cursor: string | null) => events<PollResult>("events/poll", { name, arguments: {}, cursor }, u);

async function order(u: SignedInUser, customer: string, quantity = 1) {
  const result = await callTool<{ order_no: string; total: number }>("create_order", { customer, items: [{ product: "Cooking Oil 1L", quantity }] }, as(u));
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent!;
}

function fakeBatch(bodies: unknown[], attempts = 1) {
  const outcomes: Array<"ack" | { retry: unknown } | undefined> = [];
  const messages = bodies.map((body, i) => ({
    id: `e${i}`,
    timestamp: new Date(),
    body,
    attempts,
    ack: () => (outcomes[i] = "ack"),
    retry: (options?: unknown) => (outcomes[i] = { retry: options ?? {} }),
  }));
  return { batch: { queue: QUEUE, messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, outcomes };
}
const deliverFor = (c: Company | SignedInUser, attempts = 1) => {
  const user = "user" in c ? c.user : c;
  const fb = fakeBatch([{ kind: "deliver-company-events", tenant: { orgId: user.orgId, userId: user.userId, requestId: "test" } }], attempts);
  return handleEventsBatch(fb.batch, env).then(() => fb.outcomes);
};

// ---------------------------------------------------------------------------
// A fake internet for webhooks: no real network in tests.

interface Received {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  raw: string;
}
let received: Received[] = [];
/** How each URL answers: "ok" (echoes challenges), "bad-challenge", "fail" (500) or "redirect". */
let behaviour: Record<string, "ok" | "bad-challenge" | "fail" | "redirect"> = {};
const realIo = { ...webhookIo };

beforeEach(() => {
  received = [];
  behaviour = {};
  webhookIo.resolve = async (host: string) => (host.startsWith("internal.") ? ["192.168.1.5"] : ["93.184.215.14"]);
  webhookIo.fetch = async (request: Request) => {
    const raw = await request.text();
    const body = JSON.parse(raw) as Record<string, unknown>;
    received.push({ url: request.url, headers: Object.fromEntries(request.headers), body, raw });
    const how = behaviour[request.url] ?? "ok";
    if (how === "redirect") return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
    if (how === "fail") return new Response("down", { status: 500 });
    if (body.type === "verification") return Response.json({ challenge: how === "bad-challenge" ? "wrong" : body.challenge });
    return new Response(null, { status: 204 });
  };
});
afterEach(() => Object.assign(webhookIo, realIo));

function newSecret(): string {
  return `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
}
const subscribe = (u: SignedInUser, url: string, secret = newSecret(), name = "order.created") =>
  events<{ id: string; refreshBefore: string; cursor: string }>("events/subscribe", { name, arguments: {}, delivery: { url, secret } }, u);

const eventsTo = (url: string) => received.filter((r) => r.url === url && r.body.eventId !== undefined);

async function verifySignature(r: Received, secret: string): Promise<boolean> {
  const bytes = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${r.headers["webhook-id"]}.${r.headers["webhook-timestamp"]}.${r.raw}`)));
  return r.headers["webhook-signature"] === `v1,${btoa(String.fromCharCode(...mac))}`;
}

// ---------------------------------------------------------------------------

describe("events/list", () => {
  it("describes both events with their payload schemas and the poll and webhook modes", async () => {
    const reply = await events<{ events: Array<{ name: string; delivery: string[]; inputSchema: unknown; payloadSchema: { properties: Record<string, unknown> } }> }>("events/list", {}, alice.user);
    expect(reply.error).toBeUndefined();
    const listed = reply.result!.events;
    expect(listed.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of listed) expect(e.delivery).toEqual(["poll", "webhook"]);
    expect(Object.keys(listed[0]!.payloadSchema.properties).sort()).toEqual(["customer", "order_date", "order_no", "total"]);
    expect(Object.keys(listed[1]!.payloadSchema.properties).sort()).toEqual(["month", "threshold", "total"]);
  });
});

describe("the outbox and events/poll", () => {
  it("starts from now on a null cursor, then returns the order.created of a new order, once", async () => {
    const start = await poll(alice.user, "order.created", null);
    expect(start.result).toMatchObject({ resultType: "complete", events: [], truncated: false, hasMore: false });

    const saved = await order(alice.user, "Karachi Foods", 2);
    const next = (await poll(alice.user, "order.created", start.result!.cursor)).result!;
    expect(next.events).toHaveLength(1);
    expect(next.events[0]).toMatchObject({ name: "order.created", data: { order_no: saved.order_no, total: saved.total, customer: "Karachi Foods" } });
    // No personal data beyond the customer's name.
    expect(Object.keys(next.events[0]!.data).sort()).toEqual(["customer", "order_date", "order_no", "total"]);

    const again = (await poll(alice.user, "order.created", next.cursor)).result!;
    expect(again.events).toEqual([]);
  });

  it("writes no event for an order that rolled back", async () => {
    const start = (await poll(alice.user, "order.created", null)).result!;
    const failed = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "No Such Product", quantity: 1 }] }, as(alice.user));
    expect(failed.isError).toBe(true);
    expect((await poll(alice.user, "order.created", start.cursor)).result!.events).toEqual([]);
  });

  it("sends sales.threshold_reached once, when an order takes the month across the target", async () => {
    const month = new Date().toISOString().slice(0, 7);
    const monthTotal = await asSuperuser(async (client) => {
      const { rows } = await client.query(
        `select coalesce(sum(i.quantity * i.unit_price), 0)::float8 as t from orders o join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
         where o.org_id = $1 and to_char(o.order_date, 'YYYY-MM') = $2`,
        [carol.user.orgId, month],
      );
      return rows[0].t as number;
    }, carol.database);
    const target = monthTotal + 100;
    const set = await callTool("update_company_settings", { monthlySalesTarget: target }, as(carol.user));
    expect(set.isError, set.content[0]?.text).toBeFalsy();

    const start = (await poll(carol.user, "sales.threshold_reached", null)).result!;
    await order(carol.user, "Karachi Foods"); // 560, across the target
    await order(carol.user, "Karachi Foods"); // already above: no second event
    const crossed = (await poll(carol.user, "sales.threshold_reached", start.cursor)).result!;
    expect(crossed.events).toHaveLength(1);
    expect(crossed.events[0]!.data).toMatchObject({ month, threshold: target, total: monthTotal + 560 });
  });

  it("refuses an unknown event, arguments and a cursor it didn't make", async () => {
    expect((await poll(alice.user, "order.deleted", null)).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await events("events/poll", { name: "order.created", arguments: { customer: "x" }, cursor: null }, alice.user)).error).toMatchObject({ code: -32602 });
    expect((await poll(alice.user, "order.created", "c1.not-a-number")).error).toMatchObject({ code: -32602 });
  });
});

describe("tenant isolation", () => {
  it("never shows one company's events to another, by poll or by list_recent_events (shared and dedicated)", async () => {
    const cursors = new Map<Company, string>();
    for (const c of [alice, carol, bob]) cursors.set(c, (await poll(c.user, "order.created", null)).result!.cursor);
    // Each company orders for the customer only it has (its marker).
    for (const c of [alice, carol, bob]) await order(c.user, `${c.marker} Traders`);

    for (const c of [alice, carol, bob]) {
      const seen = JSON.stringify((await poll(c.user, "order.created", cursors.get(c)!)).result);
      const listed = JSON.stringify(await callTool("list_recent_events", { limit: 50 }, as(c.user)));
      expect(seen).toContain(c.marker);
      expect(listed).toContain(c.marker);
      for (const other of [alice, carol, bob].filter((o) => o !== c)) {
        expect(seen, `${c.marker} polled ${other.marker}'s event`).not.toContain(other.marker);
        expect(listed, `${c.marker} listed ${other.marker}'s event`).not.toContain(other.marker);
      }
    }
    // Even with another company's cursor, a poll reads only the caller's own outbox.
    expect(JSON.stringify((await poll(carol.user, "order.created", "c1.0")).result)).not.toContain(alice.marker);
  });

  it("delivers webhooks only to subscribers in the same company", async () => {
    const aliceUrl = "https://hooks.alice.example/in";
    const bobUrl = "https://hooks.bob.example/in";
    expect((await subscribe(alice.user, aliceUrl)).error).toBeUndefined();
    expect((await subscribe(bob.user, bobUrl)).error).toBeUndefined();

    const saved = await order(alice.user, "Karachi Foods");
    await deliverFor(alice);
    await deliverFor(bob);
    expect(eventsTo(aliceUrl).map((r) => (r.body.data as { order_no: string }).order_no)).toContain(saved.order_no);
    expect(JSON.stringify(eventsTo(bobUrl))).not.toContain(alice.marker);
    for (const r of eventsTo(bobUrl)) expect(r.body.name === "order.created" && (r.body.data as { order_no: string }).order_no === saved.order_no && r.url === bobUrl).toBe(false);
    await events("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: aliceUrl } }, alice.user);
    await events("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: bobUrl } }, bob.user);
  });
});

describe("webhook delivery", () => {
  it("signs each delivery and ignores a duplicate delivery of the same event", async () => {
    const url = "https://hooks.carol.example/orders";
    const secret = newSecret();
    const sub = await subscribe(carol.user, url, secret);
    expect(sub.error).toBeUndefined();
    expect(sub.result!.id).toMatch(/^sub_/);
    // The handshake came first, with the subscription's id.
    expect(received[0]!.body).toMatchObject({ type: "verification" });
    expect(received[0]!.headers["x-mcp-subscription-id"]).toBe(sub.result!.id);

    const saved = await order(carol.user, "Karachi Foods");
    expect(await deliverFor(carol)).toEqual(["ack"]);
    const mine = () => eventsTo(url).filter((r) => (r.body.data as { order_no: string }).order_no === saved.order_no);
    expect(mine()).toHaveLength(1);
    const first = mine()[0]!;
    expect(await verifySignature(first, secret)).toBe(true);
    expect(first.headers["webhook-id"]).toMatch(/^msg_/);
    expect(Object.keys(first.body).sort()).toEqual(["cursor", "data", "eventId", "name", "timestamp"]);

    // The queue delivers at least once: the same message again, and even the
    // event marked unpublished again, must not send it a second time.
    expect(await deliverFor(carol, 2)).toEqual(["ack"]);
    await asSuperuser((client) => client.query("update event_outbox set published_at = null where org_id = $1 and event_id = $2", [carol.user.orgId, first.body.eventId]), carol.database);
    expect(await deliverFor(carol)).toEqual(["ack"]);
    expect(mine()).toHaveLength(1);

    // The record behind that: a claim for a delivered event is a duplicate.
    const state = userStateFor(env, carol.user);
    expect(await state.claimDelivery(sub.result!.id, String(first.body.eventId))).toMatchObject({ duplicate: true });
    await events("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } }, carol.user);
  });

  it("retries a failed delivery with the same webhook-id, and gives up after the last try", async () => {
    const url = "https://hooks.flaky.example/in";
    expect((await subscribe(alice.user, url)).error).toBeUndefined();
    behaviour[url] = "fail";
    const saved = await order(alice.user, "Karachi Foods");
    const mine = () => eventsTo(url).filter((r) => (r.body.data as { order_no: string }).order_no === saved.order_no);

    const firstTry = await deliverFor(alice, 1);
    expect(firstTry[0]).toMatchObject({ retry: { delaySeconds: 30 } });
    await deliverFor(alice, 4); // the last try: still failing, given up and marked published
    expect(mine().length).toBeGreaterThanOrEqual(2);
    expect(new Set(mine().map((r) => r.headers["webhook-id"])).size).toBe(1);
    const unpublished = await asSuperuser(async (client) => (await client.query("select count(*)::int as n from event_outbox where org_id = $1 and published_at is null", [alice.user.orgId])).rows[0].n as number, alice.database);
    expect(unpublished).toBe(0);
    await events("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } }, alice.user);
  });

  it("stops delivering to a user who was removed from the company, and drops their subscriptions", async () => {
    const member = await joinAsMember(alice.user, "Rita Removed");
    const url = "https://hooks.rita.example/in";
    expect((await subscribe(member, url)).error).toBeUndefined();
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(member.userId, alice.user.orgId).run();

    await order(alice.user, "Karachi Foods");
    await deliverFor(alice);
    expect(eventsTo(url)).toEqual([]);
    expect(await userStateFor(env, member).activeSubscriptions()).toEqual([]);
    const indexed = await asSuperuser(async (client) => (await client.query("select count(*)::int as n from event_subscribers where org_id = $1 and user_id = $2", [alice.user.orgId, member.userId])).rows[0].n as number, alice.database);
    expect(indexed).toBe(0);
  });

  it("refuses unsafe URLs, bad secrets and endpoints that fail the handshake", async () => {
    for (const url of [
      "http://hooks.example.com/in",
      "https://127.0.0.1/in",
      "https://10.1.2.3/in",
      "https://[::1]/in",
      "https://localhost/in",
      "https://intranet/in",
      "https://internal.example.com/in", // resolves to 192.168.1.5
      "https://hooks.example.com:8443/in",
      "https://user:pw@hooks.example.com/in",
    ]) {
      expect((await subscribe(alice.user, url)).error, url).toMatchObject({ code: -32602 });
    }
    expect(received).toEqual([]); // nothing was sent to any of them

    expect((await subscribe(alice.user, "https://hooks.example.com/in", "not-a-secret")).error).toMatchObject({ code: -32602 });
    expect((await subscribe(alice.user, "https://hooks.example.com/in", `whsec_${btoa("short")}`)).error).toMatchObject({ code: -32602 });

    behaviour["https://hooks.wrong.example/in"] = "bad-challenge";
    expect((await subscribe(alice.user, "https://hooks.wrong.example/in")).error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    behaviour["https://hooks.redirect.example/in"] = "redirect";
    expect((await subscribe(alice.user, "https://hooks.redirect.example/in")).error).toMatchObject({ code: -32027 });
    expect(await userStateFor(env, alice.user).activeSubscriptions()).toEqual([]);
  });
});
