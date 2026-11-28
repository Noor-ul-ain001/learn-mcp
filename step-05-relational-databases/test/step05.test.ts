import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db";

const B = "http://localhost:8787";
const REDIRECT = "https://client.example.com/cb";
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1" },
};

const b64u = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Login page jo karta hai wahi: URL ki signed query se oauth_query.
function signedQuery(url: string) {
  const p = new URL(url, B).searchParams;
  const names = new Set(p.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of p) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

/** Ek naya user: client register, sign-up, consent, token. Wahi jo Claude/ChatGPT connector jodte waqt hota hai. */
async function signUpAndConnect(name: string) {
  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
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
    resource: `${B}/mcp`,
    prompt: "create",
  });
  const start = await req(`/api/auth/oauth2/authorize?${authorize}`);
  const loginUrl = start.headers.get("location") ?? ((await start.json()) as any).url;

  await post("/api/auth/sign-up/email", { name, email, password: "password123" });
  let next = await post("/api/auth/oauth2/continue", { created: true, oauth_query: signedQuery(loginUrl) });
  if (new URL(next.url, B).pathname === "/consent") {
    next = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(next.url) });
  }
  const code = new URL(next.url, B).searchParams.get("code")!;
  const tokenRes = await exports.default.fetch(`${B}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${B}/mcp` }),
  });
  const token = ((await tokenRes.json()) as any).access_token as string;
  const userId = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub as string;
  return { token, userId };
}

let rpcId = 1;
async function mcp(token: string | null, method: string, params: Record<string, unknown> = {}, name = "") {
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
const tool = async (token: string, name: string, args: Record<string, unknown>) =>
  (await mcp(token, "tools/call", { name, arguments: args }, name)).body.result as {
    content: { text: string }[];
    structuredContent?: any;
    isError?: boolean;
  };

// ───── Neon helpers: tests dev branch (.dev.vars ka DATABASE_URL) par chalte hain aur apna data khud saaf karte hain ─────

async function orgOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(`SELECT organizationId FROM member WHERE userId = ?`).bind(userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

/** Ek company mein ek sale: 1 category, product, customer, order aur line (2 × 500 = 1000). */
async function seedOneSale(orgId: string) {
  return withDb(async (db) => {
    const cat = await db.query(`INSERT INTO categories (org_id, name) VALUES ($1, 'Test') RETURNING category_id`, [orgId]);
    const prod = await db.query(`INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Test Product', 500) RETURNING product_id`, [orgId, cat.rows[0].category_id]);
    const cust = await db.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Test Customer', 'test@example.com', 'Karachi') RETURNING customer_id`, [orgId]);
    const ord = await db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'T-1', $2, '2026-11-01') RETURNING order_id`, [orgId, cust.rows[0].customer_id]);
    await db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 2, 500)`, [orgId, ord.rows[0].order_id, prod.rows[0].product_id]);
    return { customerId: cust.rows[0].customer_id as number };
  });
}

async function deleteCompanyData(orgId: string) {
  await withDb(async (db) => {
    // order_items orders ke saath cascade se jaate hain.
    for (const t of ["orders", "customers", "products", "categories"]) await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [orgId]);
  });
}

describe("step 05: auth", () => {
  it("rejects /mcp without a token, pointing to the protected resource metadata", async () => {
    const { res } = await mcp(null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${B}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects a forged token", async () => {
    const { res } = await mcp("abc.def.ghi", "tools/list");
    expect(res.status).toBe(401);
  });

  it("publishes OAuth discovery metadata", async () => {
    const prm = (await (await exports.default.fetch(`${B}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    expect(prm.resource).toBe(`${B}/mcp`);
    const as = (await (await exports.default.fetch(`${B}/.well-known/oauth-authorization-server/api/auth`)).json()) as any;
    expect(as.issuer).toBe(`${B}/api/auth`);
    expect(as.client_id_metadata_document_supported).toBe(true);
    expect(as.registration_endpoint).toBeDefined();
  });

  it("lists only the three sales tools and the admin tool, all read-only", async () => {
    const { token } = await signUpAndConnect("Ali");
    const { body } = await mcp(token, "tools/list");
    const tools = body.result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    expect(tools.map((t) => t.name).sort()).toEqual(["answer_business_question", "compare_designs", "describe_schema", "list_company_members"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("describes the schema with org_id in every primary key", async () => {
    const { token } = await signUpAndConnect("Ali");
    const res = await tool(token, "describe_schema", {});
    expect(res.isError).toBeFalsy();
    const tables = res.structuredContent.tables as { table: string; constraints: { definition: string }[] }[];
    expect(tables.map((t) => t.table)).toEqual(["categories", "products", "customers", "orders", "order_items"]);
    for (const t of tables) {
      expect(t.constraints.find((c) => c.definition.startsWith("PRIMARY KEY"))?.definition).toContain("org_id");
    }
  });

  it("refuses a question that is not on the list (no free-form SQL)", async () => {
    const { token } = await signUpAndConnect("Ali");
    const { body } = await mcp(token, "tools/call", { name: "answer_business_question", arguments: { question: "SELECT * FROM customers" } }, "answer_business_question");
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });

  it("compare_designs shows the two-cities anomaly from the spreadsheet", async () => {
    const { token } = await signUpAndConnect("Ali");
    const res = await tool(token, "compare_designs", { comparison: "customer_cities" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.findings.join(" ")).toContain("Karachi Foods");
    // Naye user ki company khaali hai: normalized taraf kisi aur company ka data nahi aata.
    expect(res.structuredContent.normalized).toEqual([]);
  });
});

describe("step 05: security", () => {
  it("answers a CORS preflight on /mcp without a token", async () => {
    const res = await exports.default.fetch(`${B}/mcp`, { method: "OPTIONS", headers: { origin: "https://inspector.example", "access-control-request-method": "POST" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  it("refuses sign-in from another site (CSRF)", async () => {
    const res = await exports.default.fetch(`${B}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ email: "a@example.com", password: "password123" }),
    });
    expect(res.status).toBe(403);
  });

  it("rate-limits repeated failed sign-ins", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await exports.default.fetch(`${B}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: B, "cf-connecting-ip": "10.9.9.9" },
        body: JSON.stringify({ email: "nobody@example.com", password: "wrongpass1" }),
      });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });
});

describe("step 05: isolation and roles", () => {
  it("one company never sees another company's sales (cross-tenant)", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const aliOrg = await orgOf(ali.userId);
    try {
      await seedOneSale(aliOrg);
      const aliAnswer = await tool(ali.token, "answer_business_question", { question: "best_customers" });
      expect(aliAnswer.structuredContent.rows).toEqual([expect.objectContaining({ customer: "Test Customer", revenue: 1000 })]);

      // Sara ki company ka koi data nahi: na Ali ka, na demo company ka.
      for (const question of ["best_customers", "monthly_revenue", "top_products"]) {
        expect((await tool(sara.token, "answer_business_question", { question })).structuredContent.rows).toEqual([]);
      }
      const saraSchema = await tool(sara.token, "describe_schema", {});
      expect(saraSchema.structuredContent.tables.every((t: { rowsInYourCompany: number }) => t.rowsInYourCompany === 0)).toBe(true);
    } finally {
      await deleteCompanyData(aliOrg);
    }
  });

  it("the database refuses a row that points at another company's row", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const [aliOrg, saraOrg] = [await orgOf(ali.userId), await orgOf(sara.userId)];
    try {
      const { customerId } = await seedOneSale(aliOrg);
      // Sara ki company ka order, Ali ki company ke customer ki taraf: composite foreign key mana karti hai.
      await expect(
        withDb((db) => db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'X-1', $2, now())`, [saraOrg, customerId])),
      ).rejects.toThrow(/foreign key/);
    } finally {
      await deleteCompanyData(aliOrg);
      await deleteCompanyData(saraOrg);
    }
  });

  it("a member can't call the admin-only tool (role is checked on every request)", async () => {
    const sara = await signUpAndConnect("Sara");
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(sara.userId).run();
    const res = await tool(sara.token, "list_company_members", {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("403");
  });

  it("a removed user is refused on the next call, even with a valid token", async () => {
    const sara = await signUpAndConnect("Sara");
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(sara.userId).run();
    const { res } = await mcp(sara.token, "tools/list");
    expect(res.status).toBe(403);
  });
});
