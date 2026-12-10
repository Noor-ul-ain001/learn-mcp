import { readPlanCatalogue } from "../db";
import { FEATURE_NAMES, featureSchema, priceLabel } from "./plans";

// Step 20's public pages. No script at all (the CSP allows none), no
// sign-in, no company data, and no payment form: payment happens only on
// Stripe's own Checkout page, opened by the upgrade_plan tool.
//
//   /billing/plans   the plans, prices and limits (linked from limit messages)
//   /billing/done    where Stripe Checkout sends the browser back
//   /privacy, /terms the documents a directory listing links to (DISTRIBUTION.md)

function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function html(title: string, body: string, status = 200): Response {
  const doc = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Stockroom</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 44rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; line-height: 1.5; }
  h1 { font-size: 1.5rem; } h2 { font-size: 1.1rem; margin-top: 1.6rem; }
  table { border-collapse: collapse; width: 100%; } th, td { text-align: left; padding: .5rem; border-bottom: 1px solid #ddd; }
  td.n { text-align: right; } .muted { color: #555; font-size: .9rem; }
</style></head><body>${body}</body></html>`;
  return new Response(doc, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "referrer-policy": "no-referrer",
    },
  });
}

export async function plansPage(): Promise<Response> {
  let rows: Awaited<ReturnType<typeof readPlanCatalogue>>;
  try {
    rows = await readPlanCatalogue();
  } catch {
    return html("Plans", "<h1>Plans</h1><p>The plans could not be loaded just now. Try again in a moment.</p>", 503);
  }
  const includes = (features: string[]) =>
    ["Stock levels, stock counts and movements, suppliers and the dashboard", ...features.filter((f) => featureSchema.safeParse(f).success).map((f) => FEATURE_NAMES[f as keyof typeof FEATURE_NAMES])].join("; ");
  const table = rows
    .map((p) => `<tr><td><strong>${esc(p.name)}</strong></td><td>${esc(priceLabel(Number(p.price_usd_cents)))}</td><td class="n">${esc(Number(p.monthly_units).toLocaleString("en-US"))}</td><td>${esc(includes(p.features))}</td></tr>`)
    .join("");
  return html(
    "Plans",
    `<h1>Stockroom Inventory plans</h1>
<table><thead><tr><th>Plan</th><th>Price</th><th>Units a month</th><th>Includes</th></tr></thead><tbody>${table}</tbody></table>
<h2>What is a unit?</h2>
<p>Almost every request to Stockroom Inventory is 1 unit. Raising a purchase order is 10 units, because it starts an approval process that tracks the order until it is delivered. Seeing your plan and upgrading are always free. Usage resets on the 1st of each month (UTC).</p>
<h2>How to upgrade</h2>
<p>A manager of your company asks in Claude or ChatGPT: <em>"Upgrade us to Pro"</em>. Stockroom opens Stripe's secure checkout page in your browser. Card details never pass through the chat or through Stockroom. Your plan changes as soon as Stripe confirms the payment.</p>
<p class="muted">Billing runs in Stripe test mode: no real card is charged.</p>`,
  );
}

export function billingDonePage(request: Request): Response {
  const result = new URL(request.url).searchParams.get("result");
  return result === "success"
    ? html(
        "Payment received",
        `<h1>Thank you</h1><p>Stripe has your payment. Your company's plan changes as soon as Stripe confirms it, usually within a few seconds.</p>
<p>Go back to your chat and ask <em>"What plan are we on?"</em> to check.</p>`,
      )
    : html("Checkout cancelled", `<h1>Checkout cancelled</h1><p>Nothing was charged and your plan is unchanged. You can close this tab and go back to your chat.</p>`);
}

export function privacyPage(): Response {
  return html(
    "Privacy policy",
    `<h1>Stockroom privacy policy</h1>
<p class="muted">Draft for directory review. Last updated 2026-12-10. Stockroom is a fictional company used in a training bootcamp.</p>
<h2>What we collect</h2>
<p>Your name and email (to sign you in), the company you belong to and your role, the business records your company stores (customers, products, orders, policies), and a log of tool calls (who, which tool, when, the outcome; never the arguments).</p>
<h2>What we don't collect</h2>
<p>Card or bank details (Stripe holds them; we keep only Stripe's customer and subscription ids), your chat conversation, or anything from other apps you connect.</p>
<h2>How it's used</h2>
<p>Only to answer the requests you make through Claude or ChatGPT and to bill your company. Each company's data is kept apart from every other company's, enforced in the database. We don't sell data or use it to train AI models.</p>
<h2>Who processes it</h2>
<p>Cloudflare (hosting, sign-in database), Neon (business database), Stripe (payments), and the AI client you choose (Anthropic or OpenAI), which receives the answers to your requests.</p>
<h2>Keeping and deleting</h2>
<p>Data is kept while your company has an account. An admin can ask for an export or for deletion at any time; we delete within 30 days.</p>
<h2>Contact</h2>
<p>Privacy questions: through the support contact in the directory listing.</p>`,
  );
}

export function termsPage(): Response {
  return html(
    "Terms of service",
    `<h1>Stockroom terms of service</h1>
<p class="muted">Draft for directory review. Last updated 2026-12-10. Stockroom is a fictional company used in a training bootcamp.</p>
<h2>The service</h2>
<p>Stockroom Inventory gives your company's stock and purchasing data to the AI client you connect it to. Answers come from your own records; check important figures before you act on them.</p>
<h2>Accounts</h2>
<p>You must be invited to a company by one of its admins. Admins are responsible for who they invite and what role they give them.</p>
<h2>Plans and payment</h2>
<p>Plans are billed monthly through Stripe. Usage over your plan's monthly units is paused, not charged. You can cancel at any time; the plan returns to Free at the end of the period, and purchasing (new purchase orders) stops; orders already sent can still be received.</p>
<h2>Acceptable use</h2>
<p>No attempts to reach another company's data, to get around limits, or to overload the service.</p>
<h2>Liability</h2>
<p>The service is provided as is. Stockroom's liability is limited to the fees paid in the last three months.</p>`,
  );
}
