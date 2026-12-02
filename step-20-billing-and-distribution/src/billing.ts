// Step 20: billing. Book lesson 17.9 aur 20.15: qeemat server par, har call par plan ka check, aur payment AI se bahar.
//
//   Plans          Neon ki plans table (0017): free 300 calls/mahina, pro 5,000, team 25,000. Background kaam (bulk import,
//                  sales reports) sirf pro aur team par.
//   Har call       billingGate(): /mcp par, SDK se pehle. Plan aur is mahine ki usage company ke CompanyMeter Durable Object
//                  se (naam org:<orgId>). Limit poori = saaf, recoverable error aur upgrade ka raasta. Model ya widget
//                  kabhi faisla nahi karta.
//   Mehenga kaam   Jo call plan ka bara hissa (5% ya zyada) khaaye, pehle form elicitation se poochho, kitna lagega.
//   Upgrade        upgrade_plan (sirf admin) ek URL-mode elicitation lautata hai jo Stripe Checkout kholta hai: card ki
//                  details sirf Stripe ke page par, kabhi chat ya widget mein nahi. Elicitation na samajhne wale client ko
//                  wahi link text mein.
//   Checkout link  /billing/checkout?t=<sealed>: 15 minute, usi company aur user ka, HMAC se band. Kholte waqt server D1 se
//                  dobara dekhta hai ke user abhi bhi admin hai, phir Stripe session banata hai aur Neon mein us company ke
//                  naam likhta hai.
//   Webhook        /billing/webhook: Stripe ka signature check, company HAMARE record (session ya subscription) se, ek
//                  chhoti RLS policy ke zariye (0018, koi SECURITY DEFINER nahi), kabhi metadata se nahi; har event ek dafa (stripe_events), purana event naye ko nahi palatta (last_event_at).
//                  Plan tabhi badalta hai jab Stripe kehta hai, chat ke "maine pay kar diya" se kabhi nahi.
//   Background     Imports aur reports har zaroori qadam se pehle backgroundStopReason() dekhte hain: plan cancel ho
//                  gaya to kaam wahin ruk jata hai.
//
// Billing data hamesha SHARED database mein (forBilling), enterprise company ka bhi: Stripe webhook pehle se company
// nahi jaanta, is liye usay ek hi jagah dekhna hai. Har query phir bhi us company ke tenant transaction (RLS) mein.
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { forTenant, logDbError, redact, type Tenant } from "./db";
import { meterFor, type PlanState } from "./meter";
import { argsHash, ELICITATION_CAPABILITY_KEY, type Gate, openState, sealState, supportsFormElicitation, verifySealed } from "./security";
import { recheckEnvelope, type TenantContext } from "./tenant";
import { userStateFor } from "./user-state";

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const PAID_PLANS = ["pro", "team"] as const;

/**
 * Har tool call 1. Bhaari kaam zyada, kyunke yeh Queues, Workflows aur bohat si queries chalate hain:
 * sales report har MAHINE ke 25 (saal bhar = 300, Pro ka 6%), bulk import 10.
 */
export const REPORT_COST_PER_MONTH = 25;
export const TOOL_COST: Record<string, number> = { report_per_month: REPORT_COST_PER_MONTH, bulk_import_orders: 10 };
/** Billing ke apne tools hamesha muft aur hamesha chalte hain: limit poori ho tab bhi user plan dekh aur upgrade kar sake. */
export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
/** Background kaam (Queues, Workflows): sirf pro aur team. */
export const BACKGROUND_TOOLS = new Set(["generate_sales_report", "start_sales_report", "bulk_import_orders"]);
/** Is se bara hissa (monthly limit ka) khaane wali call pehle confirmation maangti hai. */
export const CONFIRM_SHARE = 0.05;
export const COST_KEY = "cost";
export const CHECKOUT_KEY = "checkout";
const CHECKOUT_LINK_TTL_MS = 15 * 60 * 1000;
const COST_CONFIRM_TTL_MS = 5 * 60 * 1000;
const STRIPE_TOLERANCE_S = 300; // Stripe ki sifarish: 5 minute se purana signature nahi

/** Report kitne mahinon ki hai (1 se 36). Ghalat tareekhein = 1; tool khud saaf error dega. */
function reportMonths(args: Record<string, unknown>): number {
  let from: string | undefined;
  let to: string | undefined;
  if (typeof args.year === "number") {
    from = `${args.year}-01-01`;
    to = `${args.year}-12-31`;
  } else if (typeof args.from === "string" && typeof args.to === "string") {
    from = args.from;
    to = args.to;
  }
  const days = from && to ? (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 : NaN;
  return Number.isFinite(days) && days > 0 ? Math.min(36, Math.ceil(days / 30.5)) : 1;
}

export function costOf(tool: string, args: Record<string, unknown> = {}): number {
  if (FREE_TOOLS.has(tool)) return 0;
  if (tool === "generate_sales_report" || tool === "start_sales_report") return REPORT_COST_PER_MONTH * reportMonths(args);
  return TOOL_COST[tool] ?? 1;
}

// ───────────── Plan, Neon se ─────────────

/** Billing ka database: hamesha shared, lekin company ki RLS ke neeche. */
export const billingTenant = (orgId: string): Tenant => ({ orgId, tier: "shared", databaseBinding: null });
export const forBilling = <T>(orgId: string, fn: (db: Client) => Promise<T>) => forTenant(billingTenant(orgId), fn);

export type PlanRow = { planId: PlanId; name: string; rank: number; monthlyCalls: number; background: boolean; priceUsd: number; lookupKey: string | null };

export async function listPlans(db: Client): Promise<PlanRow[]> {
  const r = await db.query<{ plan_id: PlanId; name: string; rank: number; monthly_calls: number; background: boolean; price_usd: number; lookup_key: string | null }>(
    `SELECT plan_id, name, rank, monthly_calls, background, price_usd, lookup_key FROM plans ORDER BY rank`,
  );
  return r.rows.map((p) => ({ planId: p.plan_id, name: p.name, rank: p.rank, monthlyCalls: p.monthly_calls, background: p.background, priceUsd: p.price_usd, lookupKey: p.lookup_key }));
}

/** Company ka plan. Billing row na ho = free. */
export async function readPlan(db: Client, orgId: string): Promise<PlanState> {
  const r = await db.query<{ plan_id: PlanId; name: string; monthly_calls: number; background: boolean; status: PlanState["status"]; version: string }>(
    `SELECT p.plan_id, p.name, p.monthly_calls, p.background, coalesce(b.status, 'active') AS status, coalesce(b.last_event_at, 0)::text AS version
       FROM plans p LEFT JOIN company_billing b ON b.org_id = $1
      WHERE p.plan_id = coalesce(b.plan_id, 'free')`,
    [orgId],
  );
  const p = r.rows[0];
  return { planId: p.plan_id, name: p.name, monthlyCalls: p.monthly_calls, background: p.background, status: p.status, version: Number(p.version) };
}

export const loadPlan = (orgId: string) => forBilling(orgId, (db) => readPlan(db, orgId));

/** Neon (source of truth) se plan parh kar company ke meter mein daalo. Webhook ke baad aur jab meter khaali ho. */
export async function syncMeter(orgId: string): Promise<PlanState> {
  const plan = await loadPlan(orgId);
  await meterFor(orgId).setPlan(orgId, plan);
  return plan;
}

/** Usage ka mahina, Pakistan ke waqt se (Stockroom ke customers wahan hain), YYYY-MM. */
export function currentPeriod(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit" }).format(new Date(now)).slice(0, 7);
}
export function resetsOn(period: string): string {
  const [y, m] = period.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

/**
 * Background handler (import, report) har zaroori qadam se pehle: kya company ka plan ABHI bhi background kaam deta hai?
 * Neon se (source of truth), meter se nahi. null = chalte raho; string = rukne ki wajah.
 */
export async function backgroundStopReason(orgId: string): Promise<string | null> {
  const plan = await loadPlan(orgId);
  if (plan.background && plan.status !== "canceled") return null;
  return `Stopped: the company's plan is now ${plan.name}${plan.status === "canceled" ? " (subscription cancelled)" : ""}, which does not include background imports and reports. An admin can upgrade with upgrade_plan, then start it again.`;
}

// ───────────── Checkout link (bahar, browser mein) ─────────────

export async function checkoutLink(ctx: Pick<TenantContext, "orgId" | "userId">, planId: PlanId, now = Date.now()): Promise<string> {
  const t = await sealState({ o: ctx.orgId, u: ctx.userId, t: "checkout", h: planId, e: now + CHECKOUT_LINK_TTL_MS, n: crypto.randomUUID() });
  return `${env.BASE_URL}/billing/checkout?t=${encodeURIComponent(t)}`;
}

/** Limit ya plan ki wajah se mana hone par: admin ko link, member ko admin se poochhne ka kaho. */
async function upgradeHint(ctx: TenantContext, plan: PlanState): Promise<string> {
  const next: PlanId = plan.planId === "free" ? "pro" : "team";
  if (plan.planId === "team") return "Your company is on the highest plan. The limit resets at the start of next month.";
  if (ctx.role !== "admin") return `Ask a company admin to upgrade (they can say "upgrade our plan to ${next}").`;
  return `To upgrade to ${next === "pro" ? "Pro" : "Team"}, call upgrade_plan, or open this link in the browser (Stripe Checkout, outside the chat; valid 15 minutes): ${await checkoutLink(ctx, next)}`;
}

// ───────────── Stripe API ─────────────

type FetchFn = typeof fetch;
function stripeKey(): string {
  const k = (env as unknown as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY;
  // Sirf test mode: live key kabhi nahi (bootcamp ka rule; production keys is machine par nahi).
  if (!k || !k.startsWith("sk_test_")) throw new Error("STRIPE_SECRET_KEY is not set to a test-mode key (sk_test_...). Run: npx wrangler secret put STRIPE_SECRET_KEY");
  return k;
}

async function stripe<T>(path: string, params: Record<string, string>, method: "GET" | "POST" = "POST", fetchFn: FetchFn = fetch): Promise<T> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetchFn(`https://api.stripe.com/v1/${path}${method === "GET" && qs ? `?${qs}` : ""}`, {
    method,
    headers: { Authorization: `Bearer ${stripeKey()}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: method === "POST" ? qs : undefined,
  });
  const json = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(`Stripe ${path}: ${redact(json.error?.message ?? String(res.status))}`);
  return json;
}

/** Server par, signed-in company ke liye Checkout session, aur Neon mein us company ke naam record. */
export async function createCheckout(ctx: Pick<TenantContext, "orgId" | "userId">, planId: PlanId, fetchFn: FetchFn = fetch): Promise<{ id: string; url: string }> {
  const { plan, customer } = await forBilling(ctx.orgId, async (db) => {
    const plans = await listPlans(db);
    const b = await db.query<{ stripe_customer_id: string | null }>(`SELECT stripe_customer_id FROM company_billing WHERE org_id = $1`, [ctx.orgId]);
    return { plan: plans.find((p) => p.planId === planId)!, customer: b.rows[0]?.stripe_customer_id ?? null };
  });
  // Price ID config mein nahi: lookup_key se (npm run stripe:setup ne banaya).
  const prices = await stripe<{ data: { id: string }[] }>("prices", { "lookup_keys[]": plan.lookupKey ?? "", active: "true" }, "GET", fetchFn);
  if (!prices.data[0]) throw new Error(`No Stripe price with lookup key ${plan.lookupKey}. Run npm run stripe:setup.`);
  const session = await stripe<{ id: string; url: string }>(
    "checkout/sessions",
    {
      mode: "subscription",
      "line_items[0][price]": prices.data[0].id,
      "line_items[0][quantity]": "1",
      success_url: `${env.BASE_URL}/billing/success`,
      cancel_url: `${env.BASE_URL}/billing/cancel`,
      // Sirf Stripe dashboard mein pehchaan ke liye. Webhook ise kabhi nahi maanta: company checkout_sessions se aati hai.
      client_reference_id: ctx.orgId,
      ...(customer ? { customer } : {}),
    },
    "POST",
    fetchFn,
  );
  await forBilling(ctx.orgId, (db) =>
    db.query(`INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)`, [ctx.orgId, session.id, planId, ctx.userId]),
  );
  return session;
}

/** GET /billing/checkout?t=...: link kholne par. Admin ka haq D1 se dobara, phir Stripe ki taraf redirect. */
export async function handleCheckoutLink(request: Request, now = Date.now(), fetchFn: FetchFn = fetch): Promise<Response> {
  const token = new URL(request.url).searchParams.get("t") ?? "";
  const s = await verifySealed(token);
  if (!s || s.t !== "checkout" || s.e < now || !PAID_PLANS.includes(s.h as (typeof PAID_PLANS)[number])) {
    return page(400, "This upgrade link is not valid or has expired", "Ask in the chat for a new one: “upgrade our plan”.");
  }
  const ctx = await recheckEnvelope(env.AUTH_DB, { orgId: s.o, userId: s.u, requestId: crypto.randomUUID() });
  if (!ctx || ctx.role !== "admin") return page(403, "Only a company admin can upgrade", "Your account is not an admin of this company any more.");
  const current = await loadPlan(ctx.orgId);
  if (PLAN_IDS.indexOf(current.planId) >= PLAN_IDS.indexOf(s.h as PlanId)) {
    return page(200, `Your company is already on ${current.name}`, "Nothing to do. You can close this tab.");
  }
  try {
    const session = await createCheckout(ctx, s.h as PlanId, fetchFn);
    return Response.redirect(session.url, 303);
  } catch (err) {
    logDbError("checkout failed", err, ctx);
    return page(502, "Stripe Checkout could not be opened", "Nothing was charged. Try again in a moment.");
  }
}

export function page(status: number, title: string, text: string): Response {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#1d1d1b}h1{font-size:1.4rem}p{color:#5f5e5a}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(text)}</p></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

// ───────────── Webhook ─────────────

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Stripe-Signature header: "t=<unix>,v1=<hex hmac>". Tests aur stripe:setup bhi isi se sign karte hain. */
export async function signStripePayload(body: string, secret: string, t: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `t=${t},v1=${hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${body}`)))}`;
}

export async function verifyStripeSignature(body: string, header: string | null, secret: string, now = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isFinite(t) || sigs.length === 0 || Math.abs(now / 1000 - t) > STRIPE_TOLERANCE_S) return false;
  const expected = (await signStripePayload(body, secret, t)).split("v1=")[1];
  // Waqt ke baraabar compare.
  return sigs.some((s) => s.length === expected.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ expected.charCodeAt(i)), 0) === 0);
}

type StripeEvent = { id: string; type: string; created: number; data: { object: Record<string, unknown> } };
export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored" | "unknown_company";

const subStatus = (s: string): PlanState["status"] =>
  s === "active" || s === "trialing" ? "active" : s === "past_due" || s === "unpaid" ? "past_due" : "canceled";

/** Event ko company ke plan par lagao: ek transaction, ek dafa, purana naye ko nahi palatta. */
export async function applyStripeEvent(event: StripeEvent): Promise<{ outcome: WebhookOutcome; orgId?: string }> {
  const obj = event.data.object;
  const isCheckout = event.type === "checkout.session.completed";
  const isSub = event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted";
  if (!isCheckout && !isSub) return { outcome: "ignored" };
  if (typeof event.id !== "string" || !event.id.startsWith("evt_") || typeof obj.id !== "string") return { outcome: "ignored" };

  // Company SIRF hamare record se (session ya subscription id), kabhi metadata se nahi. RLS ki stripe_ref_lookup policy
  // (0018) is transaction ko sirf WOHI ek row dikhati hai jis ki id signed event mein hai.
  const orgId = await forBilling("-", async (db) => {
    await db.query(`SELECT set_config('app.stripe_ref', $1, true)`, [obj.id]);
    const r = await db.query<{ org_id: string }>(
      isCheckout ? `SELECT org_id FROM checkout_sessions WHERE session_id = $1` : `SELECT org_id FROM company_billing WHERE stripe_subscription_id = $1`,
      [obj.id],
    );
    return r.rows[0]?.org_id ?? null;
  });
  if (!orgId) return { outcome: "unknown_company" };

  const outcome = await forBilling(orgId, async (db): Promise<WebhookOutcome> => {
    const fresh = await db.query(`INSERT INTO stripe_events (event_id, org_id, type) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING RETURNING 1`, [event.id, orgId, event.type]);
    if (fresh.rowCount === 0) return "duplicate";
    await db.query(`INSERT INTO company_billing (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
    // FOR UPDATE: do events ek saath aayein to ek ke baad ek, taake "purana ya naya" ka faisla sahi ho.
    const cur = await db.query<{ last: string }>(`SELECT last_event_at::text AS last FROM company_billing WHERE org_id = $1 FOR UPDATE`, [orgId]);
    if (event.created < Number(cur.rows[0].last)) return "stale";

    if (isCheckout) {
      if (obj.status !== "complete") return "ignored";
      // Plan HAMARE record se (jo session server ne banaya tha), Stripe ke payload se nahi.
      const s = await db.query<{ plan_id: PlanId }>(`SELECT plan_id FROM checkout_sessions WHERE org_id = $1 AND session_id = $2`, [orgId, obj.id]);
      await db.query(
        `UPDATE company_billing SET plan_id = $2, status = 'active', stripe_customer_id = $3, stripe_subscription_id = $4, last_event_at = $5, updated_at = now() WHERE org_id = $1`,
        [orgId, s.rows[0].plan_id, typeof obj.customer === "string" ? obj.customer : null, typeof obj.subscription === "string" ? obj.subscription : null, event.created],
      );
      await db.query(`UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2`, [orgId, obj.id]);
      return "applied";
    }

    const status = event.type === "customer.subscription.deleted" ? "canceled" : subStatus(String(obj.status ?? ""));
    // Plan badla (Stripe ke portal se)? Price ke lookup_key se, hamari plans table mein.
    const items = (obj.items as { data?: { price?: { lookup_key?: string } }[] } | undefined)?.data ?? [];
    const lookup = items[0]?.price?.lookup_key ?? null;
    const byPrice = lookup ? (await db.query<{ plan_id: PlanId }>(`SELECT plan_id FROM plans WHERE lookup_key = $1`, [lookup])).rows[0]?.plan_id : undefined;
    await db.query(
      `UPDATE company_billing SET status = $2, plan_id = CASE WHEN $2 = 'canceled' THEN 'free' ELSE coalesce($3, plan_id) END, last_event_at = $4, updated_at = now() WHERE org_id = $1`,
      [orgId, status, byPrice ?? null, event.created],
    );
    return "applied";
  });
  return { outcome, orgId };
}

/** POST /billing/webhook */
export async function handleStripeWebhook(request: Request, now = Date.now()): Promise<Response> {
  const secret = (env as unknown as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET;
  if (!secret) return new Response("Webhook secret not configured", { status: 500 });
  const body = await request.text();
  if (!(await verifyStripeSignature(body, request.headers.get("stripe-signature"), secret, now))) return new Response("Bad signature", { status: 400 });
  let event: StripeEvent;
  try {
    event = JSON.parse(body) as StripeEvent;
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  try {
    const { outcome, orgId } = await applyStripeEvent(event);
    console.log("stripe webhook", { eventId: event.id, type: event.type, outcome, orgId });
    // Subscription event apne checkout se pehle aa gaya: Stripe dobara bheje (non-2xx), tab tak hamara record ban jayega.
    if (outcome === "unknown_company" && event.type.startsWith("customer.subscription.")) return new Response("Unknown subscription, retry later", { status: 409 });
    // Duplicate par bhi: meter ko Neon ke mutabiq kar do (pichli dafa meter update fail hua ho to).
    if (orgId) await syncMeter(orgId);
    return Response.json({ received: true, outcome });
  } catch (err) {
    logDbError("stripe webhook failed", err);
    return new Response("Error", { status: 500 }); // Stripe dobara bhejega; stripe_events dobara lagne nahi deta
  }
}

// ───────────── Har tool call ka gate ─────────────

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type Args = Record<string, unknown>;

const toolResult = (id: Rpc["id"], text: string, isError = true) =>
  Response.json({ jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text }], isError } });

export function supportsUrlElicitation(params: Record<string, unknown> | undefined): boolean {
  const meta = params?._meta as Record<string, unknown> | undefined;
  const el = (meta?.[ELICITATION_CAPABILITY_KEY] as { elicitation?: Record<string, unknown> } | undefined)?.elicitation;
  return !!el && typeof el === "object" && "url" in el;
}

/**
 * securityGate ke baad, SDK se pehle. Plan ki ijazat, mehenge kaam ki confirmation, aur usage ki ginti.
 * Ginti call SE PEHLE hoti hai (Durable Object mein atomic), is liye ek saath aayi calls limit paar nahi kar saktin.
 */
export async function billingGate(body: Rpc | null, ctx: TenantContext, now = Date.now()): Promise<Gate> {
  if (!body || body.method !== "tools/call") return { kind: "pass", body, changed: false };
  const params = body.params ?? {};
  const name = typeof params.name === "string" ? params.name : "";
  const cost = costOf(name, params.arguments && typeof params.arguments === "object" ? (params.arguments as Args) : {});
  if (cost === 0) return { kind: "pass", body, changed: false };

  const meter = meterFor(ctx.orgId);
  const plan = (await meter.getPlan(ctx.orgId)) ?? (await syncMeter(ctx.orgId));
  const refuse = async (text: string): Promise<Gate> => ({ kind: "respond", outcome: "refused", tool: name, response: toolResult(body.id, `${text} ${await upgradeHint(ctx, plan)}`) });

  if (BACKGROUND_TOOLS.has(name) && (!plan.background || plan.status === "canceled")) {
    return refuse(`Not done: ${name} runs background work, which is part of the Pro and Team plans. Your company is on ${plan.name}. Nothing was changed.`);
  }

  let out: Rpc = body;
  let changed = false;
  const period = currentPeriod(now);
  if (cost / plan.monthlyCalls >= CONFIRM_SHARE) {
    const confirmed = await costConfirmation(body, ctx, name, cost, plan, period, now);
    if (confirmed.kind === "respond") return confirmed;
    out = confirmed.body ?? body;
    changed = confirmed.changed;
  }

  let r = await meter.consume(ctx.orgId, period, cost);
  if (!r.ok && r.reason === "no_plan") {
    await syncMeter(ctx.orgId);
    r = await meter.consume(ctx.orgId, period, cost);
  }
  if (!r.ok) {
    if (r.reason === "limit") {
      return refuse(
        `Monthly limit reached: your company has used ${r.used} of ${r.limit} tool calls on the ${r.plan.name} plan this month (this call needs ${cost}). Nothing was done. The count resets on ${resetsOn(period)}.`,
      );
    }
    return { kind: "respond", outcome: "refused", tool: name, response: toolResult(body.id, "Usage could not be checked for your company. Nothing was done. Try again in a moment.") };
  }
  return { kind: "pass", body: out, changed };
}

/** Plan ka bara hissa khaane wali call: pehle form (ya fallback token) se poochho. Sealed state usi company, user, tool aur arguments ki. */
async function costConfirmation(body: Rpc, ctx: TenantContext, name: string, cost: number, plan: PlanState, period: string, now: number): Promise<Gate> {
  const params = body.params ?? {};
  const raw = params.arguments && typeof params.arguments === "object" ? (params.arguments as Args) : {};
  const { confirmation_token: token, ...args } = raw;
  const hash = await argsHash(args);
  const owner = { orgId: ctx.orgId, userId: ctx.userId };
  const refuse = (why: string): Gate => ({ kind: "respond", outcome: "refused", tool: name, response: toolResult(body.id, `Not done: ${why} Nothing was used or changed. Call ${name} again to start over.`) });
  const proceed = (): Gate => {
    const { requestState: _s, inputResponses: _r, ...rest } = params;
    return { kind: "pass", changed: true, body: { ...body, params: { ...rest, arguments: args } } };
  };

  const sealed = typeof params.requestState === "string" ? params.requestState : typeof token === "string" ? token : null;
  if (sealed) {
    const s = await openState(sealed, ctx, name, hash, now);
    if (typeof s === "string") return refuse(`the confirmation is not valid (${s.replace("_", " ")}).`);
    if (typeof params.requestState === "string") {
      const answer = (params.inputResponses as Record<string, { action?: string; content?: Record<string, unknown> }> | undefined)?.[COST_KEY];
      if (answer?.action !== "accept" || answer.content?.confirm !== true) return refuse("the user did not confirm the cost.");
    }
    if (!(await userStateFor(owner).claimConfirmation(owner, s.n, s.e, now))) return refuse("this confirmation was already used.");
    return proceed();
  }

  const used = (await meterFor(ctx.orgId).usage(ctx.orgId, period)).used;
  const left = Math.max(0, plan.monthlyCalls - used);
  const pct = Math.round((cost / plan.monthlyCalls) * 1000) / 10;
  const message = `${name} uses ${cost} of your company's ${plan.monthlyCalls} monthly tool calls (${pct}%) on the ${plan.name} plan. ${left} are left this month (resets ${resetsOn(period)}).`;
  const state = await sealState({ o: ctx.orgId, u: ctx.userId, t: name, h: hash, e: now + COST_CONFIRM_TTL_MS, n: crypto.randomUUID() });
  if (supportsFormElicitation(params)) {
    return {
      kind: "respond",
      outcome: "confirmation_requested",
      tool: name,
      response: Response.json({
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: {
          resultType: "input_required",
          inputRequests: {
            [COST_KEY]: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: `${message} Go ahead?`,
                requestedSchema: {
                  type: "object",
                  properties: { confirm: { type: "boolean", title: `Yes, use ${cost} calls`, default: false } },
                  required: ["confirm"],
                },
              },
            },
          },
          requestState: state,
        },
      }),
    };
  }
  return {
    kind: "respond",
    outcome: "confirmation_requested",
    tool: name,
    response: toolResult(
      body.id,
      `Confirmation needed, nothing was used yet. ${message}\nAsk the user to confirm in the chat. Only if they agree, call ${name} again with exactly the same arguments plus confirmation_token: "${state}". It works once, only for this user, and expires in 5 minutes.`,
    ),
  };
}

// ───────────── upgrade_plan: URL-mode elicitation ─────────────

const planName = (p: PlanId) => (p === "pro" ? "Pro" : p === "team" ? "Team" : "Free");

/** Upgrade ka jawab (dono raaste): pehle se is ya bare plan par ho to sirf batao. */
export async function upgradeCheck(ctx: TenantContext, planId: PlanId): Promise<string | null> {
  const current = await loadPlan(ctx.orgId);
  if (PLAN_IDS.indexOf(current.planId) >= PLAN_IDS.indexOf(planId)) return `Your company is already on ${current.name}, so there is nothing to upgrade. Nothing was changed.`;
  return null;
}

/**
 * upgrade_plan jab client URL elicitation samajhta ho (ya uska jawab aaya ho): yahin, SDK se pehle. Baaqi clients ko
 * SDK wala tool wahi link text mein deta hai. Dono raaston mein plan SIRF Stripe ke webhook se badalta hai.
 */
export async function handleUpgradeRequest(body: Rpc | null, ctx: TenantContext, now = Date.now()): Promise<Response | null> {
  if (!body || body.method !== "tools/call") return null;
  const params = body.params ?? {};
  if (params.name !== "upgrade_plan") return null;
  if (!supportsUrlElicitation(params) && typeof params.requestState !== "string") return null;
  const args = params.arguments && typeof params.arguments === "object" ? (params.arguments as Args) : {};
  const planId = args.plan;
  if (planId !== "pro" && planId !== "team") return null; // SDK schema ka error lautayega
  const hash = await argsHash(args);

  if (typeof params.requestState === "string") {
    const s = await openState(params.requestState, ctx, "upgrade_plan", hash, now);
    if (typeof s === "string") return toolResult(body.id, `The upgrade request is not valid (${s.replace("_", " ")}). Call upgrade_plan again.`);
    const answer = (params.inputResponses as Record<string, { action?: string }> | undefined)?.[CHECKOUT_KEY];
    if (answer?.action !== "accept") return toolResult(body.id, "Upgrade cancelled. Nothing was charged and the plan is unchanged.", false);
    return toolResult(
      body.id,
      `Stripe Checkout was opened in the browser for the ${planName(planId)} plan. The plan changes only when Stripe confirms the payment (usually within a minute). Call get_my_plan to check.`,
      false,
    );
  }

  const already = await upgradeCheck(ctx, planId);
  if (already) return toolResult(body.id, already, false);
  const url = await checkoutLink(ctx, planId, now);
  const state = await sealState({ o: ctx.orgId, u: ctx.userId, t: "upgrade_plan", h: hash, e: now + CHECKOUT_LINK_TTL_MS, n: crypto.randomUUID() });
  return Response.json({
    jsonrpc: "2.0",
    id: body.id ?? null,
    result: {
      resultType: "input_required",
      inputRequests: {
        [CHECKOUT_KEY]: {
          method: "elicitation/create",
          params: {
            mode: "url",
            elicitationId: crypto.randomUUID(),
            url,
            message: `Open Stripe Checkout to upgrade your company to ${planName(planId)}. Card details are entered on Stripe's page only, never in this chat. Test mode: use card 4242 4242 4242 4242.`,
          },
        },
      },
      requestState: state,
    },
  });
}
