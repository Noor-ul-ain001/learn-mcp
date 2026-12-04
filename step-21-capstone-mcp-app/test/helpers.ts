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

// ───── Neon helpers: tests supplyloop ki "dev" branch par chalte hain aur apna data khud saaf karte hain ─────
// Setup aur cleanup owner role se (jaise ek admin script). Tools hamesha Worker ke HYPERDRIVE (supplyloop_app) se.
export async function asOwner<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: (env as unknown as { TEST_OWNER_DATABASE_URL: string }).TEST_OWNER_DATABASE_URL });
  db.on("error", () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

export async function orgOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(`SELECT organizationId FROM member WHERE userId = ?`).bind(userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

/** D1 mein role: "admin" = manager, "finance", "member" = staff. */
export const setRole = (userId: string, role: "admin" | "finance" | "member") => env.AUTH_DB.prepare(`UPDATE member SET role = ? WHERE userId = ?`).bind(role, userId).run();

/** Ek naya user doosre ki company mein (D1 mein seedha member row, phir usi company ka token). */
export async function joinCompany(orgId: string, name: string, role: "admin" | "finance" | "member") {
  const u = await signUpAndConnect(name);
  await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, u.userId, role, new Date().toISOString())
    .run();
  return signInAndConnect(u.email, orgId);
}

/** Har test company ka chhota sa catalog: 2 departments, 2 vendors, 3 products (opening stock ke saath), 2 technicians. */
export async function seedCompany(orgId: string, opts: { budget?: number; vendorNote?: string } = {}) {
  await asOwner(async (db) => {
    await db.query(`INSERT INTO departments (org_id, name, monthly_budget) VALUES ($1, 'Installations', $2), ($1, 'Retail', 500000)`, [orgId, opts.budget ?? 2_000_000]);
    await db.query(`INSERT INTO vendors (org_id, name, country, lead_time_days, notes) VALUES ($1, 'Jinko Distributor', 'China', 21, $2), ($1, 'Karachi Cables', 'Pakistan', 3, NULL)`, [orgId, opts.vendorNote ?? null]);
    await db.query(
      `INSERT INTO products (org_id, sku, name, category, unit_cost, reorder_point) VALUES
         ($1, 'SP-550', 'Jinko 550W Panel', 'solar_panel', 28000, 20),
         ($1, 'INV-10K', 'Growatt 10kW Inverter', 'inverter', 240000, 2),
         ($1, 'CBL-6', '6mm DC Cable (100m)', 'accessory', 15000, 5)`,
      [orgId],
    );
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, qty_delta, reason) SELECT $1, product_id, CASE sku WHEN 'SP-550' THEN 40 WHEN 'INV-10K' THEN 1 ELSE 10 END, 'opening' FROM products WHERE org_id = $1`,
      [orgId],
    );
    await db.query(`INSERT INTO technicians (org_id, name, skill) VALUES ($1, 'Bilal', 'solar'), ($1, 'Sana', 'both')`, [orgId]);
    await db.query(
      `UPDATE products p SET preferred_vendor_id = v.vendor_id FROM vendors v
        WHERE p.org_id = $1 AND v.org_id = $1 AND v.name = CASE WHEN p.sku = 'CBL-6' THEN 'Karachi Cables' ELSE 'Jinko Distributor' END`,
      [orgId],
    );
  });
}

export async function deleteCompanyData(orgId: string) {
  await asOwner(async (db) => {
    for (const t of ["events", "audit_log", "jobs", "stock_movements", "shipment_updates", "shipments", "purchase_orders", "approvals", "request_lines", "purchase_requests", "technicians", "products", "vendors", "departments", "company_settings"]) {
      await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [orgId]);
    }
  });
}

/**
 * Mitane ya na palatne wale tools pehli call par sirf confirmation maangte hain. Tests ke liye "user ne haan kar di":
 * fallback ka confirmation_token le kar doosri call.
 */
export async function confirmedTool(token: string, name: string, args: Record<string, unknown>) {
  const first = await tool(token, name, args);
  const m = /confirmation_token: "([^"]+)"/.exec(first.content?.[0]?.text ?? "");
  if (!m) return first;
  return tool(token, name, { ...args, confirmation_token: m[1] });
}
