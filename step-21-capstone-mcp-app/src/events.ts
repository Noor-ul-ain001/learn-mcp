// Extra: MCP Events extension (io.modelcontextprotocol/events, Beta, spec 2026-07-28). SupplyLoop ke paanch events:
//   po.approved        { poNo, requestNo, vendor, total, eta }       approval Workflow ne PO bheja
//   shipment.delayed   { poNo, vendor, eta, daysLate, status }        update_shipment (delayed) ya Workflow ka hafta-war check
//   delivery.received  { poNo, lines }                                receive_shipment
//   job.completed      { jobNo, area, product, quantity, slaMet }     complete_job
//   approval.overdue   { requestNo, step, waitingFor, hours }         Workflow ka reminder
//   stock.low          { date, count, critical, items[] }              roz ka scan (src/alerts.ts, service identity)
// Koi customer ka phone ya email payload mein nahi.
//
// Raasta: tool ya Workflow -> EVENTS queue (tenant envelope ke saath) -> consumer: Neon ki events table (event_id par ek
// dafa), phir webhooks. Delivery: poll (events/poll) aur webhook (events/subscribe); push stream nahi (-32026).
// Jo client Events nahi samajhta, us ke liye list_recent_events tool (fallback).
import { z } from "zod";
import { span } from "./observe";
import { forTenant, logDbError, type Tenant } from "./db";
import { recheckEnvelope, tenantOfOrg, TenantEnvelope, type TenantContext } from "./tenant";
import { companyStateFor, RATE_LIMIT, userStateFor, type WebhookSubscription } from "./user-state";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const NEXT_POLL_MS = 30_000;
const MAX_EVENTS = 100;
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 ghanta
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000; // spec ki sifarish: ek din tak

// Spec ke error codes.
const INVALID_PARAMS = -32602;
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT_ERROR = -32027;
const INTERNAL = -32603;

// ───────────── Event types ─────────────

export const EVENT_TYPES = [
  {
    name: "po.approved",
    description:
      "Fires when a purchase request has passed every approval and its purchase order is placed with the vendor. Payload: PO number, request number, vendor, total and expected delivery date. A good reaction is to show the shipment with track_shipment.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: { poNo: { type: "string" }, requestNo: { type: "string" }, vendor: { type: "string" }, total: { type: "number" }, eta: { type: "string", format: "date" } },
      required: ["poNo", "requestNo", "vendor", "total", "eta"],
    },
  },
  {
    name: "shipment.delayed",
    description:
      "Fires when a shipment is marked delayed, or each week it is still not delivered after its expected date. Payload: PO number, vendor, expected date, days late and status. A good reaction is to check open installation jobs that need this stock (show_dispatch_board) and tell the customers.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: { poNo: { type: "string" }, vendor: { type: "string" }, eta: { type: "string", format: "date" }, daysLate: { type: "integer" }, status: { type: "string" } },
      required: ["poNo", "vendor", "eta", "daysLate", "status"],
    },
  },
  {
    name: "delivery.received",
    description:
      "Fires when a shipment is received into the warehouse and its stock is added. Payload: PO number and the products and quantities received. A good reaction is to schedule open installation jobs that were waiting for this stock.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: { poNo: { type: "string" }, lines: { type: "array", items: { type: "object", properties: { product: { type: "string" }, quantity: { type: "integer" } } } } },
      required: ["poNo", "lines"],
    },
  },
  {
    name: "job.completed",
    description: "Fires when an installation job is marked done. Payload: job number, area, product, quantity and whether it met its SLA.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: { jobNo: { type: "string" }, area: { type: "string" }, product: { type: "string" }, quantity: { type: "integer" }, slaMet: { type: "boolean" } },
      required: ["jobNo", "area", "product", "quantity", "slaMet"],
    },
  },
  {
    name: "approval.overdue",
    description:
      "Fires when a purchase request has waited the company's approval window (approval_hours) without a decision; it expires after the same time again. Payload: request number, step, the role it waits for and the hours. A good reaction is to show the request with show_purchase_request so the right person decides.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: { requestNo: { type: "string" }, step: { type: "integer" }, waitingFor: { type: "string" }, hours: { type: "integer" } },
      required: ["requestNo", "step", "waitingFor", "hours"],
    },
  },
  {
    name: "stock.low",
    description:
      "Fires once a day (08:00 Pakistan) when products are at or below their reorder point, or will run out before their vendor's lead time at the current rate of use. Payload: the date, how many products, how many are critical, and up to 20 items with available, on order, days of cover and expected stock-out date. A good reaction is to plan the purchase with suggest_reorders.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        date: { type: "string", format: "date" },
        count: { type: "integer" },
        critical: { type: "integer" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { sku: { type: "string" }, name: { type: "string" }, available: { type: "integer" }, onOrder: { type: "integer" }, daysOfCover: { type: ["integer", "null"] }, stockoutDate: { type: ["string", "null"] } },
          },
        },
      },
      required: ["date", "count", "critical", "items"],
    },
  },
] as const;
export type EventName = (typeof EVENT_TYPES)[number]["name"];
export const EVENT_NAMES = EVENT_TYPES.map((e) => e.name) as [EventName, ...EventName[]];

export const Occurrence = z.object({
  eventId: z.string().min(1).max(200),
  name: z.enum(EVENT_NAMES),
  timestamp: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type Occurrence = z.infer<typeof Occurrence>;

/** Queue message: event aur kis company/user ki taraf se (tenant envelope). */
export const EventMessage = z.object({ envelope: TenantEnvelope, event: Occurrence });
export type EventMessage = z.infer<typeof EventMessage>;

// ───────────── Emit (producer) ─────────────

export async function emit(queue: Queue, ctx: TenantContext, event: Occurrence): Promise<void> {
  const msg: EventMessage = { envelope: { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId }, event };
  await span("queue.send", { queue: "events", orgId: ctx.orgId, requestId: ctx.requestId }, () => queue.send(msg));
}

// ───────────── Store and read ─────────────

/** Event ek dafa likho. true = naya, false = pehle se tha (queue ne do dafa diya). */
async function store(tenant: Tenant, ev: Occurrence): Promise<boolean> {
  return forTenant(tenant, async (db) => {
    const r = await db.query(
      `INSERT INTO events (org_id, event_id, name, data, occurred_at) VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT DO NOTHING RETURNING seq`,
      [tenant.orgId, ev.eventId, ev.name, JSON.stringify(ev.data), ev.timestamp],
    );
    return r.rows.length > 0;
  });
}

const cursorOf = (seq: number | string) => `seq:${seq}`;
function seqOf(cursor: string): number | null {
  const m = /^seq:(\d{1,18})$/.exec(cursor);
  return m ? Number(m[1]) : null;
}

/** Company ka sab se naya seq: "ab se" wala cursor. */
async function headSeq(tenant: Tenant): Promise<number> {
  return forTenant(tenant, async (db) => Number((await db.query<{ s: string }>(`SELECT coalesce(max(seq), 0) AS s FROM events WHERE org_id = $1`, [tenant.orgId])).rows[0].s));
}

type Row = { seq: string; event_id: string; name: EventName; data: Record<string, unknown>; occurred_at: Date };
const toOccurrence = (r: Row): Occurrence & { cursor: string } => ({
  eventId: r.event_id,
  name: r.name,
  timestamp: r.occurred_at.toISOString(),
  data: r.data,
  cursor: cursorOf(r.seq),
});

/** seq > after, purane se naye. limit + 1 parho taake pata chale aur bache hain ya nahi. */
export async function readEvents(tenant: Tenant, opts: { after: number; name?: EventName; limit: number; maxAgeMs?: number }) {
  return forTenant(tenant, async (db) => {
    const r = await db.query<Row>(
      `SELECT seq, event_id, name, data, occurred_at FROM events
        WHERE org_id = $1 AND seq > $2 AND ($3::text IS NULL OR name = $3)
          AND ($4::bigint IS NULL OR occurred_at >= now() - make_interval(secs => $4::bigint / 1000.0))
        ORDER BY seq LIMIT $5`,
      [tenant.orgId, opts.after, opts.name ?? null, opts.maxAgeMs ?? null, opts.limit + 1],
    );
    const rows = r.rows.slice(0, opts.limit);
    return { events: rows.map(toOccurrence), hasMore: r.rows.length > opts.limit, last: rows.length ? Number(rows[rows.length - 1].seq) : opts.after };
  });
}

/** list_recent_events tool: sab se naye pehle. */
export async function recentEvents(ctx: TenantContext, name: EventName | undefined, limit: number) {
  return forTenant(ctx, async (db) => {
    const r = await db.query<Row>(
      `SELECT seq, event_id, name, data, occurred_at FROM events WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) ORDER BY seq DESC LIMIT $3`,
      [ctx.orgId, name ?? null, limit],
    );
    return r.rows.map(toOccurrence);
  });
}

// ───────────── Threshold ─────────────


// ───────────── Webhooks ─────────────

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Standard Webhooks: v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>. Secret = whsec_<base64>. */
export async function signWebhook(secret: string, msgId: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", fromB64(secret.slice("whsec_".length)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${msgId}.${timestamp}.${body}`));
  return `v1,${b64(sig)}`;
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Ek POST. webhook-id event aur subscription se pakka: retry par wahi, taake receiver duplicate pehchan le. */
export async function postWebhook(sub: Pick<WebhookSubscription, "id" | "url" | "secret">, msgId: string, payload: unknown, fetchFn: FetchFn): Promise<Response> {
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  return fetchFn(sub.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": msgId,
      "webhook-timestamp": String(ts),
      "webhook-signature": await signWebhook(sub.secret, msgId, ts, body),
      "X-MCP-Subscription-Id": sub.id,
    },
    body,
    redirect: "manual", // redirect ke zariye kisi andar wale address tak na pohanchein
    signal: AbortSignal.timeout(5000),
  });
}

/**
 * Event usi company ke subscribers ko. Har subscriber ki membership pehle dobara (hata diya gaya to us ke
 * subscriptions mita do aur kuch mat bhejo). Koi delivery retry layak fail ho to false: poora message dobara.
 */
export async function deliver(authDb: D1Database, orgId: string, ev: Occurrence & { cursor?: string | null }, fetchFn: FetchFn): Promise<boolean> {
  const company = companyStateFor(orgId);
  let allOk = true;
  for (const userId of await company.listSubscribers(orgId)) {
    const member = await recheckEnvelope(authDb, { orgId, userId, requestId: `deliver:${ev.eventId}` });
    const store = userStateFor({ orgId, userId });
    const subs = await store.listSubscriptions({ orgId, userId });
    if (!member) {
      // Authority at run time: hataya gaya user ab kuch nahi paata, aur us ke subscriptions khatam.
      for (const s of subs) await store.removeSubscription({ orgId, userId }, s.id);
      await company.setSubscriber(orgId, userId, false);
      continue;
    }
    if (subs.length === 0) await company.setSubscriber(orgId, userId, false);
    for (const s of subs.filter((x) => x.name === ev.name)) {
      try {
        const res = await postWebhook(s, `msg_${ev.eventId.replace(/[^A-Za-z0-9_.:-]/g, "_")}_${s.id}`, { ...ev, cursor: ev.cursor ?? null }, fetchFn);
        // 2xx = mil gaya; 410 = receiver ne jaan boojh kar mana kiya (dobara nahi); 413 = bara (dobara faida nahi).
        if (!res.ok && res.status !== 410 && res.status !== 413) allOk = false;
      } catch {
        allOk = false; // timeout, DNS, connection: retry
      }
    }
  }
  return allOk;
}

// ───────────── Queue consumer ─────────────

/**
 * Events queue ka ek message. Duplicate (wahi event_id) store mein chhoot jata hai; webhooks phir bhi bheje jaate
 * hain (pichhli koshish fail hui ho to), aur receiver wahi webhook-id dekh kar copy pehchanta hai.
 * deliver=false: dead-letter queue (sirf store karo, taake poll aur list_recent_events mein mile).
 */
export async function processEventMessage(authDb: D1Database, body: unknown, opts: { deliver: boolean; fetchFn: FetchFn }): Promise<"ack" | "retry"> {
  const parsed = EventMessage.safeParse(body);
  if (!parsed.success) {
    console.error("events: malformed message, dropped");
    return "ack";
  }
  const { envelope, event } = parsed.data;
  try {
    const tenant = await tenantOfOrg(authDb, envelope.orgId);
    await store(tenant, event);
    const out: Occurrence[] = [event];
    if (!opts.deliver) return "ack";
    let ok = true;
    for (const ev of out) ok = (await deliver(authDb, envelope.orgId, ev, opts.fetchFn)) && ok;
    return ok ? "ack" : "retry";
  } catch (err) {
    logDbError("events: message failed, will retry", err, envelope);
    return "retry";
  }
}

// ───────────── events/* requests ─────────────

type Rpc = { id?: string | number | null; method?: string; params?: Record<string, unknown> };
const ok = (id: Rpc["id"], result: Record<string, unknown>) => Response.json({ jsonrpc: "2.0", id: id ?? null, result: { resultType: "complete", ...result } });
const fail = (id: Rpc["id"], code: number, message: string, data?: unknown) => Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });

const SECRET = /^whsec_[A-Za-z0-9+/]+=*$/;
function validSecret(s: string): boolean {
  if (!SECRET.test(s)) return false;
  try {
    const n = fromB64(s.slice(6)).length;
    return n >= 24 && n <= 64;
  } catch {
    return false;
  }
}

/** Sirf public https URL. localhost, IP addresses aur andar wale naam nahi (server ko andar ka raasta na banaya ja sake). */
export function validCallbackUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith("[") || !h.includes(".")) return false;
  return true;
}

/** Subscription ki pakki ID: (principal, url, name, arguments) ka SHA-256. Yeh sirf routing handle hai, koi ijazat nahi. */
async function subscriptionId(ctx: TenantContext, url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const key = JSON.stringify([`${ctx.orgId}:${ctx.userId}`, url, name, Object.keys(args).sort().map((k) => [k, args[k]])]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return `sub_${[...new Uint8Array(hash)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const SubscribeParams = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
  delivery: z.object({ mode: z.literal("webhook").optional(), url: z.string().max(2000), secret: z.string().max(200) }),
  cursor: z.string().nullable().optional(),
  ttlMs: z.number().int().nonnegative().nullable().optional(),
});

/** Naya ya refresh. Naye (principal, url) par pehle verification challenge (endpoint ko maanna hoga ke woh yeh chahta hai). */
export async function subscribeWebhook(ctx: TenantContext, raw: unknown, fetchFn: FetchFn): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; code: number; message: string; data?: unknown }> {
  const p = SubscribeParams.safeParse(raw);
  if (!p.success) return { ok: false, code: INVALID_PARAMS, message: `Invalid events/subscribe params: ${p.error.message}` };
  const { name, delivery } = p.data;
  if (!EVENT_NAMES.includes(name as EventName)) return { ok: false, code: NOT_FOUND, message: `No event type named "${name}".`, data: { kind: "event" } };
  if (Object.keys(p.data.arguments).length) return { ok: false, code: INVALID_PARAMS, message: `${name} takes no subscription arguments.` };
  if (!validCallbackUrl(delivery.url)) return { ok: false, code: INVALID_PARAMS, message: "delivery.url must be a public https URL (no localhost, IP addresses or internal names)." };
  if (!validSecret(delivery.secret)) return { ok: false, code: INVALID_PARAMS, message: "delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes." };

  const id = await subscriptionId(ctx, delivery.url, name, p.data.arguments);
  const owner = { orgId: ctx.orgId, userId: ctx.userId };
  const state = userStateFor(owner);
  const existing = (await state.listSubscriptions(owner)).find((s) => s.id === id);
  if (!existing) {
    const challenge = crypto.randomUUID();
    try {
      const res = await postWebhook({ id, url: delivery.url, secret: delivery.secret }, `msg_verification_${challenge}`, { type: "verification", challenge }, fetchFn);
      if (!res.ok || !(await res.text()).includes(challenge)) {
        return { ok: false, code: CALLBACK_ENDPOINT_ERROR, message: "The callback endpoint did not echo the verification challenge.", data: { reason: res.ok ? "challenge_failed" : res.status >= 500 ? "http_5xx" : "http_4xx" } };
      }
    } catch {
      return { ok: false, code: CALLBACK_ENDPOINT_ERROR, message: "The callback endpoint could not be reached.", data: { reason: "connection_refused" } };
    }
  }
  // TTL: client sujhata hai, server deta hai (1 minute se 1 din). "Kabhi expire nahi" (null) yeh server nahi deta.
  const ttl = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, p.data.ttlMs ?? DEFAULT_TTL_MS));
  const expiresAt = Date.now() + ttl;
  const put = await state.putSubscription(owner, { id, name, argumentsJson: JSON.stringify(p.data.arguments), url: delivery.url, secret: delivery.secret, expiresAt });
  if (!put.ok) return { ok: false, code: RESOURCE_EXHAUSTED, message: put.error, data: { limit: "subscriptions" } };
  await companyStateFor(ctx.orgId).setSubscriber(ctx.orgId, ctx.userId, true);
  const head = await headSeq(ctx);
  return { ok: true, result: { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: cursorOf(head), truncated: false } };
}

/**
 * /mcp par aane wali events/* request: jawab (Response), ya null (yeh events ka kaam nahi, SDK sambhale).
 */
export async function handleEventRequest(body: unknown, ctx: TenantContext, fetchFn: FetchFn): Promise<Response | null> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { id, method, params = {} } = body as Rpc;
  if (typeof method !== "string" || !method.startsWith("events/")) return null;
  try {
    switch (method) {
      case "events/list":
        return ok(id, { events: EVENT_TYPES });

      case "events/poll": {
        const name = params.name as string;
        if (!EVENT_NAMES.includes(name as EventName)) return fail(id, NOT_FOUND, `No event type named "${String(name)}".`, { kind: "event" });
        const maxEvents = Math.min(MAX_EVENTS, Math.max(1, Number(params.maxEvents ?? 50) || 50));
        const maxAgeMs = typeof params.maxAgeMs === "number" ? params.maxAgeMs : undefined;
        if (params.cursor === null || params.cursor === undefined) {
          // null = "ab se": koi event nahi, sirf taaza cursor.
          return ok(id, { events: [], cursor: cursorOf(await headSeq(ctx)), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS });
        }
        const after = typeof params.cursor === "string" ? seqOf(params.cursor) : null;
        if (after === null) return fail(id, INVALID_PARAMS, "Unknown cursor. Poll with cursor null to start from now.");
        const r = await readEvents(ctx, { after, name: name as EventName, limit: maxEvents, maxAgeMs });
        return ok(id, {
          events: r.events.map(({ cursor: _c, ...e }) => e),
          cursor: cursorOf(r.last),
          truncated: false,
          hasMore: r.hasMore,
          nextPollMs: NEXT_POLL_MS,
        });
      }

      case "events/stream":
        return fail(id, UNSUPPORTED, "Push delivery is not offered by this server. Use poll or webhook.", { feature: "deliveryMode", value: "push" });

      case "events/subscribe": {
        const limited = await userStateFor(ctx).hitRateLimit({ orgId: ctx.orgId, userId: ctx.userId });
        if (!limited.ok) return fail(id, RESOURCE_EXHAUSTED, `Rate limit reached: at most ${RATE_LIMIT} write actions per user per minute. Wait ${limited.retryAfterSeconds} second(s).`, { limit: "rate" });
        const r = await subscribeWebhook(ctx, params, fetchFn);
        return r.ok ? ok(id, r.result) : fail(id, r.code, r.message, r.data);
      }

      case "events/unsubscribe": {
        const delivery = params.delivery as { url?: unknown } | undefined;
        if (typeof params.name !== "string" || typeof delivery?.url !== "string") return fail(id, INVALID_PARAMS, "events/unsubscribe needs name and delivery.url.");
        const sid = await subscriptionId(ctx, delivery.url, params.name, (params.arguments as Record<string, unknown>) ?? {});
        const owner = { orgId: ctx.orgId, userId: ctx.userId };
        const r = await userStateFor(owner).removeSubscription(owner, sid);
        if (!r.removed) return fail(id, NOT_FOUND, "No matching subscription.", { kind: "subscription" });
        if (r.remaining === 0) await companyStateFor(ctx.orgId).setSubscriber(ctx.orgId, ctx.userId, false);
        return ok(id, {});
      }

      default:
        return fail(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    console.error("events request failed", { method, orgId: ctx.orgId, requestId: ctx.requestId, message: (err as Error).message });
    return fail(id, INTERNAL, "The events request failed. Try again in a moment.");
  }
}

