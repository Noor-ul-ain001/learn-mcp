// Sets up Stripe (TEST MODE ONLY) for Stockroom Inventory, once per Stripe account:
//
//   1. the products and monthly prices for the Pro and Team plans, found by
//      the lookup keys in db/migrations/0004_billing.sql (inventory_pro_monthly,
//      inventory_team_monthly), so no Stripe id is ever hard-coded;
//   2. the webhook endpoint for the deployed Worker, listening only for the
//      three events the server acts on. Stripe shows its signing secret
//      (whsec_...) once, when it is created: this script prints it, and you
//      store it with `wrangler secret put STRIPE_WEBHOOK_SECRET --env <env>`.
//
// Safe to run again: it reuses what already exists.
//
//   STRIPE_SECRET_KEY=sk_test_... node scripts/stripe-setup.ts --url=https://learn-mcp-step-21.<you>.workers.dev [--env=staging] [--store-secret]
//
// --store-secret pipes the new signing secret straight into
// `wrangler secret put STRIPE_WEBHOOK_SECRET --env <env>` (production unless
// --env=staging), so it is
// never printed. Without it, the secret is printed once for you to store by hand.
//
// The key is read from the environment (or the git-ignored .dev.vars), never
// from the command line, so it doesn't land in your shell history. A live key
// (sk_live_) is refused.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const PLANS = [
  { lookupKey: "inventory_pro_monthly", product: "Stockroom Inventory Pro", cents: 2900 },
  { lookupKey: "inventory_team_monthly", product: "Stockroom Inventory Team", cents: 7900 },
] as const;
const ENV = process.argv.includes("--env=staging") ? "staging" : "production";
const EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];

function secretKey(): string {
  let key = process.env.STRIPE_SECRET_KEY;
  if (!key && existsSync(".dev.vars")) {
    key = /^STRIPE_SECRET_KEY=(.+)$/m.exec(readFileSync(".dev.vars", "utf8"))?.[1]?.trim();
  }
  if (!key || !/^(sk|rk)_test_/.test(key) || key.includes("REPLACE_ME")) {
    console.error("Set STRIPE_SECRET_KEY to a Stripe TEST key (sk_test_...). Live keys are refused.");
    process.exit(1);
  }
  return key;
}

const KEY = secretKey();
const urlArg = process.argv.find((a) => a.startsWith("--url="))?.slice("--url=".length);

async function stripe<T>(method: "GET" | "POST", path: string, form: Record<string, string> = {}): Promise<T> {
  const body = new URLSearchParams(form).toString();
  const response = await fetch(`https://api.stripe.com/v1${path}${method === "GET" && body ? `?${body}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: method === "POST" ? body : undefined,
  });
  const json = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${json.error?.message ?? response.status}`);
  return json;
}

for (const plan of PLANS) {
  const existing = await stripe<{ data: Array<{ id: string }> }>("GET", "/prices", { "lookup_keys[]": plan.lookupKey, active: "true" });
  if (existing.data[0]) {
    console.log(`ok     ${plan.lookupKey} -> ${existing.data[0].id} (already there)`);
    continue;
  }
  const product = await stripe<{ id: string }>("POST", "/products", { name: plan.product });
  const price = await stripe<{ id: string }>("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookupKey,
  });
  console.log(`made   ${plan.lookupKey} -> ${price.id}`);
}

if (!urlArg) {
  console.log("\nNo --url given, so no webhook endpoint was created. For local testing use `stripe listen --forward-to localhost:8787/billing/webhook`.");
  process.exit(0);
}
const target = `${new URL(urlArg).origin}/billing/webhook`;
const endpoints = await stripe<{ data: Array<{ id: string; url: string }> }>("GET", "/webhook_endpoints", { limit: "100" });
const found = endpoints.data.find((e) => e.url === target);
if (found) {
  console.log(`\nok     webhook ${found.id} -> ${target} (already there; its secret was shown when it was created,`);
  console.log("       or reveal it in the Stripe Dashboard: Developers > Webhooks > the endpoint > Signing secret)");
} else {
  const form: Record<string, string> = { url: target, description: `Stockroom Inventory MCP server (${ENV})` };
  EVENTS.forEach((e, i) => (form[`enabled_events[${i}]`] = e));
  const created = await stripe<{ id: string; secret: string }>("POST", "/webhook_endpoints", form);
  console.log(`\nmade   webhook ${created.id} -> ${target}`);
  if (process.argv.includes("--store-secret")) {
    execFileSync("npx", ["wrangler", "secret", "put", "STRIPE_WEBHOOK_SECRET", "--env", ENV], {
      input: created.secret,
      stdio: ["pipe", "inherit", "inherit"],
      shell: process.platform === "win32",
    });
    console.log("stored STRIPE_WEBHOOK_SECRET as a Wrangler secret (not printed).");
  } else {
    console.log("Store its signing secret now (it is shown only once):");
    console.log(`  npx wrangler secret put STRIPE_WEBHOOK_SECRET --env ${ENV}    (paste: ${created.secret})`);
  }
}
