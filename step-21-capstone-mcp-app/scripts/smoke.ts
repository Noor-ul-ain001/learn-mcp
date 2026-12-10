// The release smoke test: runs against a DEPLOYED environment, the
// way Claude and ChatGPT reach it, and fails on the first thing that's wrong.
//
//   npm run smoke -- --env=staging          (default)
//   npm run smoke -- --env=production
//   (Windows PowerShell drops npm's flags: node scripts/smoke.ts --env=staging)
//
// It signs up two brand-new users, each with their own new company, through
// the real OAuth flow, and checks:
//   1. the discovery document and the 401 challenge a client starts from;
//   2. tools/list works and lists every tool the evals expect;
//   3. cross-tenant: company A changes a setting to a random value; company B
//      must not see it, and A must. This is the release's tenant-isolation
//      check against the deployed database, Hyperdrive and KV cache, which
//      the local test suite can't reach.
//
// Free: no Claude API. It leaves two empty test companies behind, which is
// why CI runs it against staging, and production only after a release.

import { readFileSync } from "node:fs";
import { callTool, deployedMcpUrl, rpc, signIn } from "./remote.ts";

const url = deployedMcpUrl();
const base = new URL(url).origin;
const WRITE = "openid profile email offline_access stockroom:read stockroom:write";
let failures = 0;

function check(ok: boolean, what: string): void {
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}`);
  if (!ok) failures++;
}

console.log(`Smoke test: ${url}`);

// 1. What a client sees before it has a token.
const metadata = await fetch(new URL("/.well-known/oauth-protected-resource/mcp", base));
const scopes = metadata.ok ? ((await metadata.json()) as { scopes_supported?: string[] }).scopes_supported ?? [] : [];
check(metadata.ok && scopes.includes("stockroom:read") && scopes.includes("stockroom:write"), "protected-resource metadata lists stockroom:read and stockroom:write");
const anonymous = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
check(anonymous.status === 401 && (anonymous.headers.get("www-authenticate") ?? "").includes("resource_metadata="), "/mcp without a token answers 401 with a resource_metadata challenge");

// 2. Two new companies.
const tokenA = await signIn(base, { scope: WRITE });
const tokenB = await signIn(base, { scope: WRITE });
const listed = await rpc<{ tools: Array<{ name: string }> }>(url, tokenA, "tools/list");
const names = new Set(listed.result?.tools.map((t) => t.name) ?? []);
const expected = (JSON.parse(readFileSync("evals/prompts.json", "utf8")) as { prompts: Array<{ expect: string }> }).prompts.map((p) => p.expect);
const missing = [...new Set(expected)].filter((n) => !names.has(n));
check(names.size > 0 && missing.length === 0, `tools/list: ${names.size} tools${missing.length ? `, missing ${missing.join(", ")}` : ", every expected tool present"}`);

// 3. Cross-tenant: A's change must never show up for B.
type Settings = { settings: { deliveryReminderDays: number } };
// A value other than the default (2), so B seeing it would be a leak.
const marker = 3 + Math.floor(Math.random() * 12);
const updated = await callTool<Settings>(url, tokenA, "update_company_settings", { deliveryReminderDays: marker });
check(!updated.isError && updated.structuredContent?.settings.deliveryReminderDays === marker, "company A (admin of its new company) can change its own setting");
const seenByA = await callTool<Settings>(url, tokenA, "get_company_settings");
check(seenByA.structuredContent?.settings.deliveryReminderDays === marker, "company A reads its own new value");
const seenByB = await callTool<Settings>(url, tokenB, "get_company_settings");
check(!seenByB.isError && seenByB.structuredContent?.settings.deliveryReminderDays !== marker, "company B does NOT see company A's value (tenant isolation)");
const companiesB = await callTool<{ companies: Array<{ id: string }> }>(url, tokenB, "list_my_companies");
check(companiesB.structuredContent?.companies.length === 1, "company B's user belongs to exactly one company: its own");

// A read-only token can't write.
const readOnly = await signIn(base);
const refused = await rpc(url, readOnly, "tools/call", { name: "update_company_settings", arguments: { deliveryReminderDays: 1 } }, "update_company_settings");
// The /mcp guard answers 403 insufficient_scope before the tool runs, so there is no result.
check(refused.result === undefined || (refused.result as { isError?: boolean }).isError === true, "a read-only token is refused on a write tool");

// The dashboard answers (a new company is empty, so its numbers are 0), and every widget page is served.
const dash = await callTool<{ kpis: { products: number } }>(url, tokenA, "show_inventory_dashboard");
check(!dash.isError && dash.structuredContent?.kpis.products === 0, "show_inventory_dashboard answers for a new, empty company");
for (const page of ["stock-table", "reorder-form", "po-card", "dashboard", "my-plan"]) {
  const uri = `ui://inventory/${page}.html`;
  const widget = await rpc<{ contents: Array<{ mimeType: string }> }>(url, tokenA, "resources/read", { uri }, uri);
  check(widget.result?.contents[0]?.mimeType === "text/html;profile=mcp-app", `${uri} is served`);
}
// A stock movement on a product that doesn't exist is a clear, recoverable error.
const missingProduct = await callTool(url, tokenA, "record_stock_movement", { product: "NO-SUCH-SKU", kind: "sale", quantity: 1 });
check(missingProduct.isError === true && /list_products/.test(missingProduct.content?.[0]?.text ?? ""), "an unknown product is refused, pointing to list_products");

// Self-serve billing: a new company is on Free, purchasing is refused before it
// runs, and an admin's upgrade returns a Stripe TEST checkout link (nothing is
// paid: the session is just created and left to expire).
const plan = await callTool<{ plan: { plan_id: string }; usage: { used: number } }>(url, tokenA, "get_my_plan");
check(!plan.isError && plan.structuredContent?.plan.plan_id === "free", "get_my_plan: a new company is on the Free plan");
const paid = await callTool(url, tokenA, "create_purchase_order", { supplier: "Anyone", lines: [{ product: "ANY-1", quantity: 1 }] });
check(paid.isError === true && /Pro|Team/.test(paid.content?.[0]?.text ?? ""), "create_purchase_order is refused on Free, naming the plans that include it");
const upgrade = await callTool<{ status: string; checkout_url?: string }>(url, tokenA, "upgrade_plan", { plan: "pro" });
check(
  !upgrade.isError && upgrade.structuredContent?.status === "checkout_link" && (upgrade.structuredContent.checkout_url ?? "").startsWith("https://checkout.stripe.com/"),
  "upgrade_plan returns a Stripe Checkout link (test mode)",
);

console.log(failures ? `\nSmoke test FAILED: ${failures} check(s).` : "\nSmoke test passed.");
process.exit(failures ? 1 : 0);
