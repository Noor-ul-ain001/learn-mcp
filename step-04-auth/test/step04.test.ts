import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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

describe("step 04: auth", () => {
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

  it("signs up, connects and uses the notes tools; the new user is admin of a personal company", async () => {
    const { token } = await signUpAndConnect("Ali");
    const created = await tool(token, "create_note", { title: "Karachi Foods", body: "Wants a price list on Friday.", tags: ["follow-up"] });
    expect(created.isError).toBeFalsy();
    const id = created.structuredContent.id;
    expect((await tool(token, "get_note", { id })).structuredContent.body).toContain("price list");

    const members = await tool(token, "list_company_members", {});
    expect(members.isError).toBeFalsy();
    expect(members.structuredContent.members).toHaveLength(1);
    expect(members.structuredContent.members[0].role).toBe("admin");
  });
});

describe("step 04: security", () => {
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

describe("step 04: isolation and roles", () => {
  it("one user can't read, list, delete or attach another user's note", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const id = (await tool(ali.token, "create_note", { title: "Ali private", body: "secret price" })).structuredContent.id;

    expect((await tool(sara.token, "get_note", { id })).isError).toBe(true);
    expect((await tool(sara.token, "delete_note", { id })).isError).toBe(true);
    expect((await tool(sara.token, "list_notes", {})).structuredContent.notes).toEqual([]);
    const { body } = await mcp(sara.token, "resources/read", { uri: `note://${id}` }, `note://${id}`);
    expect(body.error?.message).toContain("not found");

    // Ali ka note abhi bhi wahin hai.
    expect((await tool(ali.token, "get_note", { id })).structuredContent.body).toBe("secret price");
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
