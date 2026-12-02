// npm run stripe:setup: Stripe (TEST MODE) mein Stockroom ke do paid plans banao: product + monthly price, har price ka
// lookup_key wahi jo Neon ki plans table mein hai (stockroom_pro_monthly, stockroom_team_monthly). Server price ID
// config mein nahi rakhta, lookup_key se dhoondta hai. Dobara chalao to kuch dobara nahi banta (pehle dhoondta hai).
//
// .dev.vars se STRIPE_SECRET_KEY (sk_test_...). Live key par yeh script mana kar deti hai.
const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be a TEST-mode key (sk_test_...).");
  process.exit(1);
}

async function stripe<T>(path: string, params: Record<string, string>, method: "GET" | "POST" = "POST"): Promise<T> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" ? `?${qs}` : ""}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: method === "POST" ? qs : undefined,
  });
  const json = (await res.json()) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(`${path}: ${json.error?.message ?? res.status}`);
  return json;
}

const PLANS = [
  { lookupKey: "stockroom_pro_monthly", name: "Stockroom Pro", usd: 19, description: "5,000 tool calls a month, background imports and sales reports" },
  { lookupKey: "stockroom_team_monthly", name: "Stockroom Team", usd: 49, description: "25,000 tool calls a month, background imports and sales reports" },
];

for (const p of PLANS) {
  const found = await stripe<{ data: { id: string }[] }>("prices", { "lookup_keys[]": p.lookupKey, active: "true" }, "GET");
  if (found.data[0]) {
    console.log(`✓ ${p.name}: price ${found.data[0].id} already exists (${p.lookupKey})`);
    continue;
  }
  const product = await stripe<{ id: string }>("products", { name: p.name, description: p.description });
  const price = await stripe<{ id: string }>("prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(p.usd * 100),
    "recurring[interval]": "month",
    lookup_key: p.lookupKey,
  });
  console.log(`+ ${p.name}: product ${product.id}, price ${price.id} (${p.lookupKey}, $${p.usd}/month)`);
}
console.log("\nNext: in Stripe (test mode) add a webhook endpoint https://<your-worker>/billing/webhook for checkout.session.completed,");
console.log("customer.subscription.updated and customer.subscription.deleted, then: npx wrangler secret put STRIPE_WEBHOOK_SECRET");
