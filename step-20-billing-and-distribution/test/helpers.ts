// Test helpers jo dono test files use karti hain: naya user jodna (OAuth), MCP calls, aur Neon setup/cleanup.
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";

export const B = "http://localhost:8787";
export const REDIRECT = "https://client.example.com/cb";
export const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1" },
};

export const b64u = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Login page jo karta hai wahi: URL ki signed query se oauth_query.
export function signedQuery(url: string) {
  const p = new URL(url, B).searchParams;
  const names = new Set(p.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of p) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

/** Ek naya user: client register, sign-up, consent, token. Wahi jo Claude/ChatGPT connector jodte waqt hota hai. */
export async function signUpAndConnect(name: string, email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`) {
  return connect({ name, email, signUp: true });
}

/** Step 16: wahi OAuth flow, lekin token kisi aur server (resource) ke liye maango. Server mana kare to token khali. */
export async function signUpAndConnectFor(name: string, resource: string) {
  return connect({ name, email: `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`, signUp: true, resource });
}

/**
 * Step 7: purane user ka dobara connect (sign-in). Kai companies hon to /choose-company wala kaam:
 * organization/set-active (orgId, ya pehli company) phir oauth2/continue postLogin. Token usi company ka.
 */
export async function signInAndConnect(email: string, orgId?: string) {
  return connect({ name: "", email, signUp: false, orgId });
}

async function connect({ name, email, signUp, orgId, resource = `${B}/mcp` }: { name: string; email: string; signUp: boolean; orgId?: string; resource?: string }) {
  const jar = new Map<string, string>();
  // Har test user apne IP se aata hai, taake sign-up rate limit (10 second mein 3) tests ko na roke.
  const ip = `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const req = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", B);
    headers.set("cf-connecting-ip", ip);
    headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await exports.default.fetch(B + path, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  const post = async (path: string, body: unknown) => {
    const res = await req(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json()) as any;
    if (!res.ok) throw new Error(`${path} ${res.status}: ${JSON.stringify(data)}`);
    return data;
  };

  const client = await post("/api/auth/oauth2/register", {
    client_name: "Test client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    scope: "openid profile email offline_access",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    resource,
    ...(signUp ? { prompt: "create" } : {}),
  });
  const start = await req(`/api/auth/oauth2/authorize?${authorize}`);
  const loginUrl = start.headers.get("location") ?? ((await start.json()) as any).url;

  let next: { url: string };
  if (signUp) {
    await post("/api/auth/sign-up/email", { name, email, password: "password123" });
    next = await post("/api/auth/oauth2/continue", { created: true, oauth_query: signedQuery(loginUrl) });
  } else {
    next = await post("/api/auth/sign-in/email", { email, password: "password123", oauth_query: signedQuery(loginUrl) });
  }
  if (new URL(next.url, B).pathname === "/choose-company") {
    // Koi company na di ho to user ki apni personal company (slug personal-<userId>).
    const me = (await (await req("/api/auth/get-session")).json()) as { user: { id: string } };
    const orgs = (await (await req("/api/auth/organization/list")).json()) as { id: string; slug: string }[];
    const own = orgs.find((o) => o.slug === `personal-${me.user.id.toLowerCase()}`);
    await post("/api/auth/organization/set-active", { organizationId: orgId ?? own?.id ?? orgs[0].id });
    next = await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: signedQuery(next.url) });
  }
  if (new URL(next.url, B).pathname === "/consent") {
    next = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(next.url) });
  }
  const code = new URL(next.url, B).searchParams.get("code")!;
  const tokenRes = await exports.default.fetch(`${B}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource }),
  });
  const token = (((await tokenRes.json()) as any).access_token as string | undefined) ?? "";
  if (!token) return { token, userId: "", email }; // step 16: server ne token dene se mana kiya
  const userId = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub as string;
  // Step 20: naya user ki company "team" plan par, taake purane tests (imports, reports, ...) plan ki limit se na rukein.
  // Billing tests setPlan se khud free ya pro rakhte hain.
  if (signUp) await setPlan(await orgOf(userId), "team");
  return { token, userId, email };
}

let rpcId = 1;
export async function mcp(token: string | null, method: string, params: Record<string, unknown> = {}, name = "") {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    "mcp-name": name,
    host: new URL(B).host, // asli clients hamesha Host bhejte hain; MCP handler is ke baghair mana karta hai
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await exports.default.fetch(`${B}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params: { ...params, _meta: META } }),
  });
  return { res, body: (await res.json()) as any };
}
export const tool = async (token: string, name: string, args: Record<string, unknown>) =>
  (await mcp(token, "tools/call", { name, arguments: args }, name)).body.result as {
    content: { text: string }[];
    structuredContent?: any;
    isError?: boolean;
  };

// ───── Neon helpers: tests step-10-dev branch par chalte hain aur apna data khud saaf karte hain ─────
// Setup aur cleanup owner role se (TEST_OWNER_DATABASE_URL), jaise ek admin script. Tools hamesha
// Worker ke HYPERDRIVE (connector role) se chalte hain, bilkul production ki tarah.
// Step 7: "enterprise" = enterprise company ka apna database (TEST_ENTERPRISE_OWNER_DATABASE_URL).
export type Which = "shared" | "enterprise";
export async function asOwner<T>(fn: (db: Client) => Promise<T>, which: Which = "shared"): Promise<T> {
  const e = env as unknown as { TEST_OWNER_DATABASE_URL: string; TEST_ENTERPRISE_OWNER_DATABASE_URL: string };
  const db = new Client({ connectionString: which === "enterprise" ? e.TEST_ENTERPRISE_OWNER_DATABASE_URL : e.TEST_OWNER_DATABASE_URL });
  db.on("error", () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Step 20: company ka plan seedha Neon mein (owner role), jaise Stripe ka webhook karta. Meter agli call par Neon se parhta hai. */
export async function setPlan(orgId: string, plan: "free" | "pro" | "team", extra: { customer?: string; subscription?: string; lastEventAt?: number } = {}) {
  await asOwner((db) =>
    db.query(
      `INSERT INTO company_billing (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_at) VALUES ($1, $2, 'active', $3, $4, $5)
       ON CONFLICT (org_id) DO UPDATE SET plan_id = $2, status = 'active', stripe_customer_id = coalesce($3, company_billing.stripe_customer_id),
         stripe_subscription_id = coalesce($4, company_billing.stripe_subscription_id), last_event_at = $5`,
      [orgId, plan, extra.customer ?? null, extra.subscription ?? null, extra.lastEventAt ?? 0],
    ),
  );
  // Meter ki copy bhi (asli raasta: webhook ke baad syncMeter). Version = last_event_at, taake baad ka webhook ise badal sake.
  const meter = env.COMPANY_METER.get(env.COMPANY_METER.idFromName(`org:${orgId}`));
  const calls = { free: 300, pro: 5000, team: 25000 }[plan];
  await meter.setPlan(orgId, { planId: plan, name: plan[0].toUpperCase() + plan.slice(1), monthlyCalls: calls, background: plan !== "free", status: "active", version: extra.lastEventAt ?? 0 });
}

export async function orgOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(`SELECT organizationId FROM member WHERE userId = ?`).bind(userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

/** Ek company mein ek sale: 1 category, product, customer, order aur line (2 × 500 = 1000). */
export async function seedOneSale(orgId: string, which: Which = "shared", customer = "Test Customer") {
  return asOwner(async (db) => {
    const cat = await db.query(`INSERT INTO categories (org_id, name) VALUES ($1, 'Test') RETURNING category_id`, [orgId]);
    const prod = await db.query(`INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Test Product', 500) RETURNING product_id`, [orgId, cat.rows[0].category_id]);
    const cust = await db.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'test@example.com', 'Karachi') RETURNING customer_id`, [orgId, customer]);
    const ord = await db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'T-1', $2, '2026-11-01') RETURNING order_id`, [orgId, cust.rows[0].customer_id]);
    await db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 2, 500)`, [orgId, ord.rows[0].order_id, prod.rows[0].product_id]);
    return { customerId: cust.rows[0].customer_id as number };
  }, which);
}

/** n orders (T-1..T-n), har ek 2026-11-0n ko, ek line: 2 × 500. */
export async function seedOrders(orgId: string, n: number) {
  await seedOneSale(orgId); // T-1, category, product, customer
  await asOwner(async (db) => {
    for (let k = 2; k <= n; k++) {
      const o = await db.query(
        `INSERT INTO orders (org_id, order_no, customer_id, order_date)
         SELECT $1, $2, customer_id, $3 FROM customers WHERE org_id = $1 RETURNING order_id`,
        [orgId, `T-${k}`, `2026-11-0${k}`],
      );
      await db.query(
        `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         SELECT $1, $2, 1, product_id, 2, 500 FROM products WHERE org_id = $1`,
        [orgId, o.rows[0].order_id],
      );
    }
  });
}

export async function deleteCompanyData(orgId: string, which: Which = "shared") {
  await asOwner(async (db) => {
    // order_items orders ke saath cascade se jaate hain; step 8: policy passages documents ke saath.
    for (const t of ["audit_log", "events", "sales_reports", "imports", "orders", "customers", "products", "categories", "policy_documents", "company_playbooks"]) await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [orgId]);
  }, which);
}

/** Company ko enterprise tier par: D1 tenant table mein row (tenant router isi ko parhta hai). */
export async function makeEnterprise(orgId: string, binding = "TENANT_DB_ENTERPRISE") {
  await env.AUTH_DB.prepare(`INSERT INTO tenant (orgId, tier, databaseBinding) VALUES (?, 'enterprise', ?)`).bind(orgId, binding).run();
}


/**
 * Step 16: mitane wale tools (clear_draft, remove_member, add_policy_document) pehli call par sirf confirmation
 * maangte hain. Tests ke liye "user ne haan kar di": fallback ka confirmation_token le kar doosri call.
 */
export async function confirmedTool(token: string, name: string, args: Record<string, unknown>) {
  const first = await tool(token, name, args);
  const m = /confirmation_token: "([^"]+)"/.exec(first.content?.[0]?.text ?? "");
  if (!m) return first;
  return tool(token, name, { ...args, confirmation_token: m[1] });
}
