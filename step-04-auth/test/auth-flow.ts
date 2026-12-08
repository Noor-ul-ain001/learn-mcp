import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";

// Signs a new user in the way an MCP client does, through the Worker itself:
// register a client (DCR), /oauth2/authorize with PKCE, sign up, consent, and
// exchange the code at /oauth2/token. The result is a real access token for
// /mcp, so the tests go through the same token check as Claude and ChatGPT.

const BASE = env.BETTER_AUTH_URL;
const REDIRECT_URI = "http://127.0.0.1:6274/oauth/callback";

export interface SignedInUser {
  accessToken: string;
  userId: string;
  orgId: string;
  email: string;
}

// Sign-in and sign-up are rate limited per IP (3 per 10 seconds), and
// Cloudflare tells the Worker the IP in CF-Connecting-IP. Each test user
// gets its own made-up address, as real users would, so tests don't trip it.
function callFrom(ip: string) {
  return (path: string, init?: RequestInit) => {
    const request = new Request(new URL(path, BASE), init);
    const headers = new Headers(request.headers);
    headers.set("cf-connecting-ip", ip);
    return exports.default.fetch(new Request(request, { headers }));
  };
}

/** A random address from 198.18.0.0/15, the range set aside for testing. */
export function testIp(): string {
  const n = crypto.getRandomValues(new Uint8Array(3));
  return `198.${18 + (n[0]! % 2)}.${n[1]}.${n[2]}`;
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...array)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Follows a Better Auth step that answers either 302 or { redirect, url }. */
async function nextUrl(response: Response): Promise<URL> {
  const location = response.headers.get("location") ?? ((await response.json()) as { url?: string }).url;
  expect(location, `expected a redirect, got HTTP ${response.status}`).toBeTruthy();
  return new URL(location!, BASE);
}

export async function signUpAndConnect(name = "Test User"): Promise<SignedInUser> {
  const call = callFrom(testIp());
  // 1. Register a public client (the DCR fallback; CIMD needs a public URL).
  const registered = await call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "vitest", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  // 2. Start the authorization with PKCE, bound to this server's /mcp.
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const resource = new URL("/mcp", BASE).toString();
  const authorize = new URL("/api/auth/oauth2/authorize", BASE);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  })) {
    authorize.searchParams.set(key, value);
  }
  const signInPage = await nextUrl(await call(authorize.toString(), { redirect: "manual" }));
  expect(signInPage.pathname).toBe("/sign-in");

  // 3. Sign up on that page. The signed query resumes the flow.
  const email = `${crypto.randomUUID()}@example.com`;
  const signedUp = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name, email, password: "correct-horse-battery", oauth_query: signInPage.search.slice(1) }),
  });
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const consentPage = await nextUrl(signedUp);
  expect(consentPage.pathname).toBe("/consent");

  // 4. Approve on the consent page.
  const consented = await call("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie },
    body: JSON.stringify({ accept: true, oauth_query: consentPage.search.slice(1) }),
  });
  const callback = await nextUrl(consented);
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();

  // 5. Exchange the code for tokens.
  const tokenResponse = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const { access_token: accessToken } = (await tokenResponse.json()) as { access_token: string };
  const claims = JSON.parse(atob(accessToken.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as {
    sub: string;
    org_id: string;
  };
  return { accessToken, userId: claims.sub, orgId: claims.org_id, email };
}
