// The three pages the OAuth flow sends a browser to:
//
//   /sign-in         email and password sign-in or sign-up
//   /select-company  pick which company to connect as (only with 2+ companies)
//   /consent         approve or deny the client that is asking for access
//
// and one outside it:
//
//   /accept-invitation  join a company with a link from invite_member
//
// Better Auth redirects here with a signed query (sig=...) that carries the
// original /oauth2/authorize parameters. Each page sends that query back as
// oauth_query, Better Auth checks the signature and resumes the flow, and the
// page follows the URL it returns. The pages hold no OAuth logic themselves.
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { Auth } from "./auth";

/** Escape text for HTML, so names chosen by users or clients render as text. */
function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Shared script: post JSON to Better Auth with the page's signed query, then
// follow the URL Better Auth returns (the next page, or the client's callback).
const FLOW_SCRIPT = `
const oauthQuery = location.search.slice(1);
async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || data.error || "Request failed (" + res.status + ")");
  return data;
}
function follow(data) {
  if (data && data.url) { location.href = data.url; return; }
  throw new Error("Signed in, but the sign-in link has expired. Go back to your app and connect again.");
}
function showError(e) { document.getElementById("error").textContent = e.message; }
`;

function page(title: string, body: string, script: string, shared = FLOW_SCRIPT): Response {
  // A fresh nonce per response: only our own inline script may run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Stockroom</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .8rem 0 .2rem; }
  input[type=email], input[type=password], input[type=text] { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; cursor: pointer; }
  .muted { color: #555; font-size: .9rem; } #error { color: #b00020; min-height: 1.2rem; }
  .box { border: 1px solid #ccc; border-radius: 6px; padding: .8rem 1rem; margin: 1rem 0; }
  code { word-break: break-all; }
</style></head>
<body>${body}<p id="error" role="alert"></p>
<script nonce="${nonce}">${shared}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "referrer-policy": "no-referrer",
    },
  });
}

function errorPage(status: number, message: string): Response {
  const res = page("Something went wrong", `<h1>Something went wrong</h1><p>${esc(message)}</p>`, "");
  return new Response(res.body, { status, headers: res.headers });
}

export function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">An app is asking to connect to your Stockroom Inventory data.</p>
<form id="form">
  <label for="name" id="name-label" hidden>Your name</label>
  <input id="name" type="text" autocomplete="name" hidden>
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="email" required>
  <label for="password">Password (8 characters or more)</label>
  <input id="password" type="password" autocomplete="current-password" minlength="8" required>
  <button id="submit" type="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>`,
    `
let signUp = false;
document.getElementById("toggle").addEventListener("click", (e) => {
  e.preventDefault();
  signUp = !signUp;
  for (const id of ["name", "name-label"]) document.getElementById(id).hidden = !signUp;
  document.getElementById("name").required = signUp;
  document.getElementById("submit").textContent = signUp ? "Create account" : "Sign in";
  e.target.textContent = signUp ? "Have an account? Sign in" : "New here? Create an account";
});
document.getElementById("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    const data = signUp
      ? await post("/sign-up/email", { name: document.getElementById("name").value, email, password })
      : await post("/sign-in/email", { email, password });
    follow(data);
  } catch (err) { showError(err); }
});`,
  );
}

export async function selectCompanyPage(request: Request, auth: Auth): Promise<Response> {
  let companies: { id: string; name: string }[];
  try {
    companies = await auth.api.listOrganizations({ headers: request.headers });
  } catch {
    return errorPage(401, "Your session has ended. Go back to your app and connect again.");
  }
  if (companies.length === 0) {
    return errorPage(403, "Your account does not belong to any company yet.");
  }
  const options = companies
    .map(
      (c, i) =>
        `<label><input type="radio" name="company" value="${esc(c.id)}"${i === 0 ? " checked" : ""}> ${esc(c.name)}</label>`,
    )
    .join("");
  return page(
    "Choose a company",
    `<h1>Which company are you connecting?</h1>
<p class="muted">The app will only see this company's data. To use another one, connect again.</p>
<form id="form">${options}<button type="submit">Continue</button></form>`,
    `
document.getElementById("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const organizationId = new FormData(e.target).get("company");
  try {
    await post("/organization/set-active", { organizationId });
    follow(await post("/oauth2/continue", { postLogin: true }));
  } catch (err) { showError(err); }
});`,
  );
}

/** Only https: links are rendered as links; anything else stays plain text. */
function safeLink(value: unknown): string {
  const text = String(value ?? "");
  return text.startsWith("https:") ? `<a href="${esc(text)}" rel="noreferrer">${esc(text)}</a>` : esc(text);
}

/** Where the response goes: the host, or the whole URI for app schemes. */
function redirectTarget(uri: string): string {
  try {
    const url = new URL(uri);
    return url.host || uri;
  } catch {
    return uri;
  }
}

export async function consentPage(request: Request, auth: Auth): Promise<Response> {
  // Trust only the signed parameters. Anything else in the URL is ignored.
  const params = new URL(request.url).searchParams;
  const signed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const query = new URLSearchParams([...params].filter(([key]) => signed.has(key))).toString();
  const { secret } = await auth.$context;
  if (!(await verifyOAuthQueryParams(query, secret))) {
    return errorPage(400, "This approval link was changed or has expired. Go back to your app and connect again.");
  }
  const verified = new URLSearchParams(query);
  const clientId = verified.get("client_id") ?? "";
  const scopes = (verified.get("scope") ?? "").split(" ").filter(Boolean);
  const redirectUri = verified.get("redirect_uri") ?? "";

  let client: { client_name?: string; client_uri?: string };
  try {
    client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers });
  } catch {
    return errorPage(401, "Your session has ended, or this app is unknown. Go back to your app and connect again.");
  }

  // client_name and client_uri are what the client says about itself, not
  // proof. For a CIMD client the client_id is a URL, and its host is proof of
  // who published the document, so we show it. We never load the client's logo.
  const isCimd = clientId.startsWith("https://");
  const scopeItems = scopes.map((s) => `<li><code>${esc(s)}</code></li>`).join("");
  return page(
    "Allow access",
    `<h1>Allow access to Stockroom?</h1>
<div class="box">
  <p><strong>${esc(client.client_name || "An unnamed app")}</strong> <span class="muted">(name supplied by the app)</span></p>
  ${isCimd ? `<p class="muted">Published by <strong>${esc(new URL(clientId).host)}</strong></p>` : `<p class="muted">Client ID <code>${esc(clientId)}</code></p>`}
  ${client.client_uri ? `<p class="muted">Says it is ${safeLink(client.client_uri)}</p>` : ""}
  <p class="muted">After you answer, you go back to <strong>${esc(redirectTarget(redirectUri))}</strong></p>
</div>
<p>It is asking for:</p><ul>${scopeItems || "<li>basic access</li>"}</ul>
<button id="allow" type="button">Allow</button> <button id="deny" type="button">Deny</button>`,
    `
async function answer(accept) {
  try { follow(await post("/oauth2/consent", { accept })); } catch (err) { showError(err); }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));`,
  );
}

// The accept page is not part of an OAuth flow, so its script sends no
// oauth_query (Better Auth would try to verify one and refuse the call).
const SESSION_SCRIPT = `
async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || data.error || "Request failed (" + res.status + ")");
  return data;
}
function showError(e) { document.getElementById("error").textContent = e.message; }
`;

/**
 * Where an invitee joins a company. They sign in (or sign up) with the email
 * the invitation was made for, then the organization plugin's own
 * accept-invitation endpoint checks the invitation is open, not expired, for
 * their email, and that the email is verified, and adds them as a member.
 * The page shows nothing about the invitation or the company before that, so
 * a leaked link tells a stranger nothing.
 */
export function acceptInvitationPage(request: Request): Response {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) return errorPage(400, "This invitation link is incomplete. Ask your admin to send it again.");
  return page(
    "Join a company",
    `<h1>Join a company on Stockroom</h1>
<p class="muted">Sign in with the email address the invitation was made for. New here? Create an account with that address first.</p>
<form id="form">
  <label for="name" id="name-label" hidden>Your name</label>
  <input id="name" type="text" autocomplete="name" hidden>
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="email" required>
  <label for="password">Password (8 characters or more)</label>
  <input id="password" type="password" autocomplete="current-password" minlength="8" required>
  <input id="invitation" type="hidden" value="${esc(id)}">
  <button id="submit" type="submit">Sign in and join</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>
<p id="done" hidden>You have joined. Go back to Claude or ChatGPT, connect to Stockroom again, and choose this company when asked.</p>`,
    `
let signUp = false;
document.getElementById("toggle").addEventListener("click", (e) => {
  e.preventDefault();
  signUp = !signUp;
  for (const id of ["name", "name-label"]) document.getElementById(id).hidden = !signUp;
  document.getElementById("name").required = signUp;
  document.getElementById("submit").textContent = signUp ? "Create account and join" : "Sign in and join";
  e.target.textContent = signUp ? "Have an account? Sign in" : "New here? Create an account";
});
document.getElementById("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    if (signUp) await post("/sign-up/email", { name: document.getElementById("name").value, email, password });
    else await post("/sign-in/email", { email, password });
    await post("/organization/accept-invitation", { invitationId: document.getElementById("invitation").value });
    document.getElementById("form").hidden = true;
    document.getElementById("toggle").hidden = true;
    document.getElementById("done").hidden = false;
  } catch (err) { showError(err); }
});`,
    SESSION_SCRIPT,
  );
}
