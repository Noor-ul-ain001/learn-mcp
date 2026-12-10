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
  /** The company this access token speaks for (its org_id claim). */
  orgId: string;
  email: string;
  /** The browser session from signing up, for connecting again or joining a company. */
  cookie: string;
  /** The made-up IP this user's requests come from. */
  ip: string;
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
type Call = ReturnType<typeof callFrom>;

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

/** Decodes an access token's claims (no check: the server checks them). */
export function claimsOf(accessToken: string): { sub: string; org_id: string } {
  return JSON.parse(atob(accessToken.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { sub: string; org_id: string };
}

// Step 16: the scopes the test client asks for. Every token gets read and
// write unless a test asks for less with withRequestedScope().
let scopeOverride: string | undefined;

/** Runs `run` with sign-ins asking for `scope` instead of the default. */
export async function withRequestedScope<T>(scope: string, run: () => Promise<T>): Promise<T> {
  scopeOverride = scope;
  try {
    return await run();
  } finally {
    scopeOverride = undefined;
  }
}

/** Registers a client (the DCR fallback; CIMD needs a public URL) and starts /oauth2/authorize with PKCE. */
async function startAuthorization(call: Call, cookie?: string) {
  const registered = await call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "vitest", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const resource = new URL("/mcp", BASE).toString();
  const authorize = new URL("/api/auth/oauth2/authorize", BASE);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: scopeOverride ?? "openid profile email offline_access stockroom:read stockroom:write",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  })) {
    authorize.searchParams.set(key, value);
  }
  const first = await nextUrl(await call(authorize.toString(), { redirect: "manual", ...(cookie && { headers: { cookie } }) }));
  return { clientId, verifier, resource, first };
}

/** Approves on the consent page and exchanges the code for an access token. */
async function consentAndExchange(call: Call, cookie: string, consentPage: URL, flow: { clientId: string; verifier: string; resource: string }) {
  expect(consentPage.pathname).toBe("/consent");
  const consented = await call("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie },
    body: JSON.stringify({ accept: true, oauth_query: consentPage.search.slice(1) }),
  });
  const callback = await nextUrl(consented);
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenResponse = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: flow.clientId,
      code_verifier: flow.verifier,
      resource: flow.resource,
    }),
  });
  expect(tokenResponse.status).toBe(200);
  return ((await tokenResponse.json()) as { access_token: string }).access_token;
}

/** Signs a new user up through the OAuth flow, connecting as their new personal company. */
export async function signUpAndConnect(name = "Test User", email = `${crypto.randomUUID()}@example.com`): Promise<SignedInUser> {
  const ip = testIp();
  const call = callFrom(ip);
  const flow = await startAuthorization(call);
  expect(flow.first.pathname).toBe("/sign-in");

  // Sign up on the sign-in page. The signed query resumes the flow.
  const signedUp = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name, email, password: "correct-horse-battery", oauth_query: flow.first.search.slice(1) }),
  });
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const accessToken = await consentAndExchange(call, cookie, await nextUrl(signedUp), flow);
  const claims = claimsOf(accessToken);
  return { accessToken, userId: claims.sub, orgId: claims.org_id, email, cookie, ip };
}

/**
 * Connects an existing, signed-in user again, choosing `orgId` on the
 * select-company page, exactly as the page's script does: set the active
 * company, then continue the flow. Returns the user with the new token.
 * Throws (through expect) if the server refuses the company.
 */
export async function connectAs(user: SignedInUser, orgId: string): Promise<SignedInUser> {
  const call = callFrom(user.ip);
  const flow = await startAuthorization(call, user.cookie);
  let consentPage = flow.first;
  if (flow.first.pathname === "/select-company") {
    const oauthQuery = flow.first.search.slice(1);
    const chosen = await chooseCompany(user, orgId, oauthQuery);
    expect(chosen.status, "set-active").toBe(200);
    consentPage = await nextUrl(
      await call("/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie: user.cookie },
        body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
      }),
    );
  }
  const accessToken = await consentAndExchange(call, user.cookie, consentPage, flow);
  return { ...user, accessToken, orgId: claimsOf(accessToken).org_id };
}

/** What the select-company page posts to make a company active. Returns the raw response. */
export function chooseCompany(user: SignedInUser, orgId: string, oauthQuery = ""): Promise<Response> {
  return callFrom(user.ip)("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: user.cookie },
    body: JSON.stringify({ organizationId: orgId, ...(oauthQuery && { oauth_query: oauthQuery }) }),
  });
}

/** What the accept-invitation page posts, signed in as `user`. Returns the raw response. */
export function acceptInvitation(user: SignedInUser, invitationId: string): Promise<Response> {
  return callFrom(user.ip)("/api/auth/organization/accept-invitation", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: user.cookie },
    body: JSON.stringify({ invitationId }),
  });
}
