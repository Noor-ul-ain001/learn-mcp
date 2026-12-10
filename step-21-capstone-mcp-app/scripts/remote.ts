// Talking to a DEPLOYED server from your computer or CI, the way an MCP
// client does: the OAuth sign-in (client registration, PKCE, sign-up or
// sign-in, consent, token) and JSON-RPC calls to /mcp. Used by the evals
// (scripts/evals.ts) and the smoke test (scripts/smoke.ts).
//
// Never prints a token or a password.

import { readFileSync } from "node:fs";

const PROTOCOL_VERSION = "2026-07-28";
const REDIRECT_URI = "http://127.0.0.1:6274/oauth/callback";

/** Every variable from .dev.vars, then the environment (which wins). */
export function localVars(): Record<string, string | undefined> {
  const vars: Record<string, string> = {};
  try {
    for (const line of readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m) vars[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
    }
  } catch {
    // No .dev.vars (CI): the environment only.
  }
  return { ...vars, ...process.env };
}

/**
 * The /mcp URL of a deployed environment: --url=..., or --env=production (step 19 has no staging)
 * read from wrangler.jsonc's env block, or EVAL_MCP_URL.
 */
export function deployedMcpUrl(argv: string[] = process.argv): string {
  const url = argv.find((a) => a.startsWith("--url="))?.slice(6) ?? localVars().EVAL_MCP_URL;
  if (url) return url;
  const envName = argv.find((a) => a.startsWith("--env="))?.slice(6) ?? "production"; // step 19 deploys production only
  const wrangler = readFileSync("wrangler.jsonc", "utf8");
  const block = wrangler.slice(wrangler.indexOf(`"${envName}": {`));
  const authUrl = /"BETTER_AUTH_URL"\s*:\s*"(https:[^"]+)"/.exec(block)?.[1];
  if (!authUrl) throw new Error(`No environment "${envName}" with a BETTER_AUTH_URL in wrangler.jsonc. Pass --url=https://.../mcp.`);
  return new URL("/mcp", authUrl).toString();
}

export interface SignInOptions {
  /** Sign in as this existing user; without it a new user (and company) is signed up. */
  email?: string;
  password?: string;
  scope?: string;
}

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** Signs in through the server's OAuth flow and returns an access token for /mcp. */
export async function signIn(base: string, options: SignInOptions = {}): Promise<string> {
  const registered = await fetch(new URL("/api/auth/oauth2/register", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "stockroom-scripts", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
  });
  if (registered.status !== 201) throw new Error(`Client registration failed: HTTP ${registered.status}`);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const resource = new URL("/mcp", base).toString();
  const authorize = new URL("/api/auth/oauth2/authorize", base);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: options.scope ?? "openid profile email offline_access stockroom:read",
    state: "scripts",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  })) authorize.searchParams.set(k, v);

  const next = async (r: Response) => new URL(r.headers.get("location") ?? ((await r.json()) as { url: string }).url, base);
  const oauthQuery = (await next(await fetch(authorize, { redirect: "manual" }))).search.slice(1);

  const existing = options.email && options.password;
  const signed = await fetch(new URL(existing ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(
      existing
        ? { email: options.email, password: options.password, oauth_query: oauthQuery }
        : { name: "Script User", email: `script-${crypto.randomUUID()}@example.com`, password: base64url(crypto.getRandomValues(new Uint8Array(18))), oauth_query: oauthQuery },
    ),
  });
  if (signed.status !== 200) throw new Error(`Sign-in failed: HTTP ${signed.status}.`);
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  let page = await next(signed);

  // A user in several companies picks one: the first, as the select page would offer.
  if (page.pathname === "/select-company") {
    const orgs = (await (await fetch(new URL("/api/auth/organization/list", base), { headers: { cookie } })).json()) as Array<{ id: string }>;
    const q = page.search.slice(1);
    await fetch(new URL("/api/auth/organization/set-active", base), {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie },
      body: JSON.stringify({ organizationId: orgs[0]!.id, oauth_query: q }),
    });
    page = await next(
      await fetch(new URL("/api/auth/oauth2/continue", base), {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie },
        body: JSON.stringify({ postLogin: true, oauth_query: q }),
      }),
    );
  }
  if (page.pathname === "/consent") {
    page = await next(
      await fetch(new URL("/api/auth/oauth2/consent", base), {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie },
        body: JSON.stringify({ accept: true, oauth_query: page.search.slice(1) }),
      }),
    );
  }
  const code = page.searchParams.get("code");
  if (!code) throw new Error(`Expected an authorization code, landed on ${page.pathname}.`);

  const token = await fetch(new URL("/api/auth/oauth2/token", base), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource }),
  });
  if (token.status !== 200) throw new Error(`Token exchange failed: HTTP ${token.status}`);
  return ((await token.json()) as { access_token: string }).access_token;
}

export interface RpcReply<R> {
  result?: R;
  error?: { code: number; message: string };
}

/** One JSON-RPC request to /mcp, in the 2026-07-28 shape (no session, metadata in _meta). */
export async function rpc<R>(url: string, token: string, method: string, params: Record<string, unknown> = {}, name?: string): Promise<RpcReply<R>> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name && { "mcp-name": name }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-scripts", version: "0.1.0" },
        },
      },
    }),
  });
  const text = await response.text();
  // The reply is JSON, or one SSE "data:" line.
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  if (!json) return { error: { code: response.status, message: `HTTP ${response.status}` } };
  return JSON.parse(json) as RpcReply<R>;
}

export interface ToolReply<T> {
  structuredContent?: T;
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}

/** Calls one tool and returns its result (or throws on a protocol error). */
export async function callTool<T>(url: string, token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolReply<T>> {
  const reply = await rpc<ToolReply<T>>(url, token, "tools/call", { name, arguments: args }, name);
  if (!reply.result) throw new Error(`${name}: ${reply.error?.message ?? "no result"}`);
  return reply.result;
}
