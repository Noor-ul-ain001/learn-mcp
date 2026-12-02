// npm run stripe:webhook -- <worker-url>: Stripe (TEST MODE) mein is Worker ka webhook endpoint banao, sirf teen events ke
// saath jo server samajhta hai. Stripe signing secret (whsec_...) sirf banate waqt deta hai: yeh script use .dev.vars mein
// likhti hai (screen par nahi). Phir: npx wrangler secret put STRIPE_WEBHOOK_SECRET (wahi value).
import { readFileSync, writeFileSync } from "node:fs";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be a TEST-mode key (sk_test_...).");
  process.exit(1);
}
const base = process.argv[2];
if (!base?.startsWith("https://")) {
  console.error("Usage: npm run stripe:webhook -- https://<your-worker>.workers.dev");
  process.exit(1);
}
const url = `${base.replace(/\/$/, "")}/billing/webhook`;
const EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];

async function stripe<T>(path: string, params: URLSearchParams, method: "GET" | "POST" = "POST"): Promise<T> {
  const res = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" ? `?${params}` : ""}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: method === "POST" ? params.toString() : undefined,
  });
  const json = (await res.json()) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(`${path}: ${json.error?.message ?? res.status}`);
  return json;
}

const existing = await stripe<{ data: { id: string; url: string }[] }>("webhook_endpoints", new URLSearchParams({ limit: "100" }), "GET");
const found = existing.data.find((e) => e.url === url);
if (found) {
  console.log(`Endpoint already exists (${found.id}) for ${url}. Stripe shows its signing secret only in the dashboard: copy it from there.`);
  process.exit(0);
}

const params = new URLSearchParams({ url, description: "Stockroom MCP server (bootcamp step 20)" });
for (const e of EVENTS) params.append("enabled_events[]", e);
const created = await stripe<{ id: string; secret: string }>("webhook_endpoints", params);

// Secret sirf .dev.vars mein (git-ignored), kabhi console par nahi.
const file = ".dev.vars";
const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !l.startsWith("STRIPE_WEBHOOK_SECRET="));
lines.push(`STRIPE_WEBHOOK_SECRET=${created.secret}`);
writeFileSync(file, lines.join("\n").replace(/\n+$/, "") + "\n");
console.log(`+ Webhook endpoint ${created.id} -> ${url}`);
console.log(`  Events: ${EVENTS.join(", ")}`);
console.log("  Signing secret saved to .dev.vars (STRIPE_WEBHOOK_SECRET). Now set it on the Worker.");
