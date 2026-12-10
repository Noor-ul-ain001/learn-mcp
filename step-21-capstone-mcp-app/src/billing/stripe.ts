import { env } from "cloudflare:workers";
import { z } from "zod";

// Stripe, over its plain HTTPS API with fetch (no SDK: one less dependency,
// and the two calls we make are small). TEST MODE ONLY: this module refuses a
// live key, a live event, and a live Checkout session.
//
// The two secrets are read only here (ARCHITECTURE.md, R14):
//   STRIPE_SECRET_KEY      sk_test_... (or a restricted rk_test_ key), to create Checkout sessions
//   STRIPE_WEBHOOK_SECRET  whsec_...,  to verify that a webhook really came from Stripe

const API = "https://api.stripe.com/v1";
/** How old a signed webhook may be before it is refused (Stripe's own default). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export class BillingNotConfigured extends Error {
  constructor(what: string) {
    super(`${what} is not set on this server.`);
    this.name = "BillingNotConfigured";
  }
}

/** Stripe answered with an error. Only its type and code are kept, never the message. */
export class StripeError extends Error {
  readonly status: number;
  constructor(status: number, type: string | undefined) {
    super(`Stripe error ${status}${type ? ` (${type})` : ""}`);
    this.name = "StripeError";
    this.status = status;
  }
}

function secretKey(): string {
  const key = env.STRIPE_SECRET_KEY;
  if (typeof key !== "string" || key.length === 0) throw new BillingNotConfigured("STRIPE_SECRET_KEY");
  // Test mode only, enforced here rather than trusted to the person deploying.
  if (!/^(sk|rk)_test_/.test(key)) throw new BillingNotConfigured("A Stripe TEST key (sk_test_ or rk_test_)");
  return key;
}

/** Is billing set up on this server (a test key and a webhook secret)? */
export function billingConfigured(): boolean {
  return typeof env.STRIPE_SECRET_KEY === "string" && /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY) && typeof env.STRIPE_WEBHOOK_SECRET === "string" && env.STRIPE_WEBHOOK_SECRET.startsWith("whsec_");
}

async function stripe<T>(method: "GET" | "POST", path: string, form: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
  const body = new URLSearchParams(form).toString();
  const url = method === "GET" ? `${API}${path}?${body}` : `${API}${path}`;
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${secretKey()}`, ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: method === "POST" ? body : undefined,
  });
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new StripeError(response.status, (json as { error?: { type?: string } } | null)?.error?.type);
  return schema.parse(json);
}

/** The active price behind a plan's lookup key, or null if it hasn't been created (scripts/stripe-setup.ts). */
export async function priceForLookupKey(lookupKey: string): Promise<string | null> {
  const list = await stripe("GET", "/prices", { "lookup_keys[]": lookupKey, active: "true", limit: "1" }, z.object({ data: z.array(z.object({ id: z.string() })) }));
  return list.data[0]?.id ?? null;
}

export interface CheckoutRequest {
  priceId: string;
  /** Our company id, as a reference shown in Stripe's dashboard only. The webhook never trusts it. */
  reference: string;
  customerId: string | null;
  successUrl: string;
  cancelUrl: string;
}

/** Creates a subscription Checkout session on Stripe's own page. Returns its id and URL. */
export async function createCheckoutSession(req: CheckoutRequest): Promise<{ id: string; url: string }> {
  const form: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": req.priceId,
    "line_items[0][quantity]": "1",
    success_url: req.successUrl,
    cancel_url: req.cancelUrl,
    client_reference_id: req.reference,
  };
  if (req.customerId) form.customer = req.customerId;
  const session = await stripe("POST", "/checkout/sessions", form, z.object({ id: z.string().regex(/^cs_test_/), url: z.string().url() }));
  return session;
}

// ---------------------------------------------------------------------------
// Webhooks

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two hex strings. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Signs `${timestamp}.${payload}` the way Stripe does. Exported for the tests. */
export async function signPayload(secret: string, timestamp: number, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
}

/**
 * Verifies a Stripe-Signature header (t=<seconds>,v1=<hex>[,v1=...]) over the
 * RAW body, before anything in it is believed. Refuses a missing or wrong
 * signature and one older than the tolerance (a replay).
 */
export async function verifyStripeSignature(payload: string, header: string | null, now: number = Date.now()): Promise<boolean> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) throw new BillingNotConfigured("STRIPE_WEBHOOK_SECRET");
  if (!header) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isInteger(t) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await signPayload(secret, t, payload);
  return signatures.some((s) => sameHex(s, expected));
}

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9]{1,250}$`));

const subscriptionObject = z.object({
  id: id("sub"),
  customer: z.string(),
  status: z.string().max(40),
  current_period_end: z.number().int().optional(),
  items: z
    .object({
      data: z.array(z.object({ price: z.object({ lookup_key: z.string().nullable().optional() }), current_period_end: z.number().int().optional() })),
    })
    .optional(),
});

const stripeEventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/),
  type: z.string().max(100),
  created: z.number().int().positive(),
  livemode: z.boolean(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

/** The events this server acts on, reduced to what it uses. */
export type BillingEvent =
  | { id: string; created: number; type: "checkout.session.completed"; sessionId: string; customerId: string | null; subscriptionId: string | null }
  | { id: string; created: number; type: "customer.subscription.updated"; subscriptionId: string; status: string; lookupKey: string | null; periodEnd: number | null }
  | { id: string; created: number; type: "customer.subscription.deleted"; subscriptionId: string };

export type ParsedEvent = { kind: "billing"; event: BillingEvent } | { kind: "other"; type: string } | { kind: "invalid"; reason: string };

/** Turns a verified webhook body into a BillingEvent, or says why not. */
export function parseStripeEvent(body: string): ParsedEvent {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { kind: "invalid", reason: "not JSON" };
  }
  const parsed = stripeEventSchema.safeParse(json);
  if (!parsed.success) return { kind: "invalid", reason: "not a Stripe event" };
  const e = parsed.data;
  if (e.livemode) return { kind: "invalid", reason: "live-mode event refused: this server runs Stripe in test mode only" };
  const base = { id: e.id, created: e.created };
  if (e.type === "checkout.session.completed") {
    const s = z.object({ id: z.string().regex(/^cs_test_[A-Za-z0-9]{1,250}$/), customer: z.string().nullable().optional(), subscription: z.string().nullable().optional() }).safeParse(e.data.object);
    if (!s.success) return { kind: "invalid", reason: "bad checkout session" };
    return { kind: "billing", event: { ...base, type: e.type, sessionId: s.data.id, customerId: s.data.customer ?? null, subscriptionId: s.data.subscription ?? null } };
  }
  if (e.type === "customer.subscription.updated" || e.type === "customer.subscription.deleted") {
    const s = subscriptionObject.safeParse(e.data.object);
    if (!s.success) return { kind: "invalid", reason: "bad subscription" };
    if (e.type === "customer.subscription.deleted") return { kind: "billing", event: { ...base, type: e.type, subscriptionId: s.data.id } };
    const item = s.data.items?.data[0];
    return {
      kind: "billing",
      event: { ...base, type: e.type, subscriptionId: s.data.id, status: s.data.status, lookupKey: item?.price.lookup_key ?? null, periodEnd: s.data.current_period_end ?? item?.current_period_end ?? null },
    };
  }
  return { kind: "other", type: e.type };
}
