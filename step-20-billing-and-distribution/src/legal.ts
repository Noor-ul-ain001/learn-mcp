// Step 20: directory listing ke liye public privacy policy aur terms (/privacy, /terms). Claude aur ChatGPT ke directories
// dono public URLs maangte hain. Matn DISTRIBUTION.md ke draft jaisa; asli company apne vakeel se dekhwaye.
const STYLE = `body{font:16px/1.6 system-ui,sans-serif;max-width:44rem;margin:6vh auto;padding:0 1.2rem;color:light-dark(#1d1d1b,#f2f1ec);background:light-dark(#fff,#1f1f1e)}
:root{color-scheme:light dark}h1{font-size:1.6rem}h2{font-size:1.1rem;margin-top:1.6rem}li{margin:.25rem 0}.muted{color:light-dark(#5f5e5a,#b5b3ab)}`;

function doc(title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${title} · Stockroom</title><style>${STYLE}</style></head><body>${body}</body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600" } },
  );
}

export const privacyPage = () =>
  doc(
    "Privacy policy",
    `<h1>Privacy policy</h1><p class="muted">Stockroom sales assistant · last updated 2 December 2026 · draft</p>
<p>Stockroom runs the Stockroom sales assistant, an MCP server that AI assistants such as Claude and ChatGPT connect to.</p>
<h2>What we store</h2><ul>
<li>Your account: name, email and a hashed password.</li>
<li>Your company membership and role.</li>
<li>Your company's business records: customers, products, orders and policy documents.</li>
<li>Usage counts per company per month.</li>
<li>An audit log of which tool was called, by whom, when, and whether it succeeded. Never the tool's arguments.</li></ul>
<h2>What we don't store</h2><ul><li>Chat transcripts.</li>
<li>Card or bank details. Payment happens on Stripe's own page, and Stripe sends us only a customer ID, a subscription ID and the plan.</li></ul>
<h2>How companies are kept apart</h2><p>Every company's data is separated by row-level security in the database and by company-specific names in our caches and counters. One company never sees another's data.</p>
<h2>Processors</h2><ul><li>Cloudflare: hosting, and Workers AI for search embeddings.</li><li>Neon: database.</li><li>Stripe: payments.</li>
<li>The AI assistant you connect, which receives the tool results you ask for.</li></ul>
<h2>Retention and your rights</h2><p>Business data is kept while your company's account is active, and deleted within 30 days of a written request or account closure. Audit logs are kept for 12 months. You can ask for a copy of your data, or for its deletion.</p>
<h2>Contact</h2><p>privacy@stockroom.example (placeholder until Stockroom's domain is live).</p>`,
  );

export const termsPage = () =>
  doc(
    "Terms of service",
    `<h1>Terms of service</h1><p class="muted">Stockroom sales assistant · last updated 2 December 2026 · draft</p>
<h2>Plans</h2><ul><li><strong>Free:</strong> 300 tool calls a month, no background imports or reports.</li>
<li><strong>Pro ($19 a month):</strong> 5,000 tool calls, with background imports and reports.</li>
<li><strong>Team ($49 a month):</strong> 25,000 tool calls, with background imports and reports.</li></ul>
<p>Usage resets on the 1st of each month (Pakistan time). Calls over the limit are refused, never charged as overage. A report costs 25 calls per month it covers, and a bulk import costs 10.</p>
<h2>Billing</h2><p>Subscriptions renew monthly through Stripe. If you cancel, your company returns to the Free plan and any queued background work stops.</p>
<h2>Your responsibilities</h2><p>You are responsible for the data you import and for the actions you approve in your AI assistant. Destructive actions always ask you to confirm first.</p>
<h2>Service</h2><p>The service is provided as is, with reasonable efforts at availability. No automated scraping or load testing without permission.</p>`,
  );
