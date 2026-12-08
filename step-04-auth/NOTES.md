Live MCP URL: https://learn-mcp-step-04.awaismudasir10.workers.dev/mcp

# Step 04 notes: Better Auth with D1

The step 3 notes server, now signed in with OAuth:

- **Sign-in:** email and password through Better Auth, with users, sessions, companies and OAuth clients in Cloudflare D1 (`learn-mcp-step-04-auth`).
- **Companies and roles:** the organization plugin. A user's first sign-in creates a personal company with them as its `admin`. Others join as `member`.
- **OAuth for MCP:** `mcp()` from `@better-auth/mcp` is the authorization server, `cimd()` accepts Client ID Metadata Documents, and `jwt()` signs the access tokens. Dynamic Client Registration is on only as a fallback for older clients.
- **Protected `/mcp`:** a request without a valid token gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. The company comes from the token's `org_id`. The role is read from the `member` table on every request, so removing or demoting someone takes effect on their next call.
- **Per-user notes:** every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, so each user sees only their own notes.
- **New tool:** `list_company_members`, for admins only. A member gets a `Forbidden (403)` error.

## Which client registration each client uses

| Client | How it identifies itself |
| --- | --- |
| ChatGPT | CIMD: its `client_id` is `https://chatgpt.com/oauth/client.json`, which this server fetches. Checked against the deployed server: the document is accepted and the flow goes to `/sign-in`. |
| claude.ai and Claude Desktop | Claude supports CIMD and DCR. This server advertises `client_id_metadata_document_supported: true`, so Claude can use CIMD, and DCR is there if it doesn't. |
| MCP Inspector | DCR (`/api/auth/oauth2/register`), the fallback. |

## Run, test and deploy

From `step-04-auth/`:

```powershell
npm install
npm run dev
npm run typecheck
npm test
npm run deploy
```

Local setup: copy `.dev.vars.example` to `.dev.vars` and put a random 32-byte secret in it. Apply the auth schema to the local D1 once:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
```

The schema in `migrations/0001_better_auth.sql` was generated with Better Auth's CLI, using `auth.config.ts` and an empty in-memory SQLite database:

```powershell
npx auth generate --config auth.config.ts --output migrations/0001_better_auth.sql --yes
```

`migrations/0002_rate_limit.sql` adds the `rateLimit` table, so sign-in limits are kept in D1 and shared by every Worker isolate.

There are 62 tests. Each test file gets a fresh D1 with the schema applied, and signs a user in through the real OAuth flow (register, authorize with PKCE, sign up, consent, token). `test/auth.test.ts` covers the 401 challenge, discovery, and the caller reaching tool handlers. `test/isolation.test.ts` checks that one user can't list, read, delete or attach another user's note, and that a member can't call `list_company_members`. `test/cimd-fetch.test.ts` checks that the CIMD fetcher refuses each redirect (301, 302, 303, 307, 308), lets 304 Not Modified through with `If-None-Match` sent, and refuses bad URLs. `test/security.test.ts` checks CORS and the sign-in rate limit.

Production secret: `BETTER_AUTH_SECRET` is set with `npx wrangler secret put BETTER_AUTH_SECRET`. It is a different value from the local one and is never in the code. `BETTER_AUTH_URL` is a plain variable in `wrangler.jsonc`.

## Sign-in checklist

Before you start, sign out of any old connector for this server, so the client starts a fresh sign-in.

### claude.ai

1. Go to **Settings**, then **Connectors**, then **Add custom connector**.
2. Name it `Stockroom notes (step 04)` and paste `https://learn-mcp-step-04.awaismudasir10.workers.dev/mcp`. Leave the OAuth client ID and secret empty.
3. Click **Connect**. A browser tab opens this server's `/sign-in` page.
4. Click **New here? Create an account**, then enter your name, email and a password of 8 characters or more.
5. On the consent page, check that it shows the redirect host (a `claude.ai` or `claude.com` address), then click **Allow**.
6. Back in Claude, the connector shows as connected. In a new chat, ask: "Create a note titled Karachi Foods with the text: wants a price list on Friday", then "List my notes".
7. Ask "Who is in my company?" to see `list_company_members` return you as `admin`.
8. Take the screenshot for `claude.png`.

### Claude Desktop

Connectors added on claude.ai appear in Claude Desktop under the same account. Open a new chat, switch on the connector under the **+** (or tools) menu, and run the same two requests. If it asks you to sign in again, follow steps 3 to 5 above.

### ChatGPT

1. Go to **Settings**, then the apps section, and turn on the option for custom MCP servers (ChatGPT Plugins, formerly called developer mode).
2. Create a new app or connector with `https://learn-mcp-step-04.awaismudasir10.workers.dev/mcp` and choose **OAuth** authentication.
3. ChatGPT registers itself with CIMD. Leave the client ID and secret empty unless it asks for them.
4. Sign in on `/sign-in`. You can use the same account as in Claude, and you'll see the same notes. On the consent page, check that the redirect host is `chatgpt.com`, then click **Allow**.
5. In a chat with the app switched on, ask "List my notes" and "Create a note titled Lahore Traders with the text: payment due Monday".
6. Take the screenshot for `chatgpt.png`.

### If something goes wrong

- **"Couldn't connect" before the sign-in page appears:** check that `https://learn-mcp-step-04.awaismudasir10.workers.dev/.well-known/oauth-protected-resource/mcp` opens in a browser.
- **"This approval link was changed or has expired":** the sign-in link lasts 10 minutes. Start the connection again from the client.
- **"You are not a member of this company any more":** disconnect, then connect again and choose a company you still belong to.
- **Logs:** run `npx wrangler tail learn-mcp-step-04` while you try again.

## Security review (instruction 8)

Fixed:

- **Rate limit:** Better Auth only switches its rate limit on by default when `NODE_ENV` is `production`, and it reads the client IP from `X-Forwarded-For`, which anyone can set. It is now always on, stored in D1, and keyed on `CF-Connecting-IP`, which Cloudflare sets itself. A fourth sign-in attempt within ten seconds gets 429.
- **Invitations:** `requireEmailVerificationOnInvitation` is on, so nobody can accept an invitation for an email address they haven't verified. No invitation tool exists yet, but this closes the gap before one does.
- **CORS:** the discovery documents, JWKS, token, registration and revocation endpoints and `/mcp` answer browser preflights and expose `WWW-Authenticate`, so a browser-based client can complete sign-in. The cookie endpoints (sign-in, consent, session) get no CORS headers, so another site can't call them with the user's cookies.
- **CIMD fetcher:** a public IPv6 address was refused as if it were a single-label name. The new tests caught this, and it is fixed.

Checked and fine: tokens are checked for signature, issuer, audience (`/mcp`) and expiry, and membership is re-checked in D1 on every call. Redirect URIs must match exactly what the client registered. The secret lives only in `.dev.vars` and `wrangler secret`. The sign-in pages send a per-response CSP nonce and `frame-ancestors 'none'`.

## Known limits

- **CIMD fetcher (`src/cimd-fetch.ts`):** refuses non-HTTPS URLs, credentials, private and special-use hosts, and every redirect, and lets 304 through. Workers can't pin a DNS answer, so a public hostname that resolves to a private address isn't caught here. A Worker's fetch leaves from Cloudflare's network, with no private network of ours behind it.
- **List-changed notifications:** `create_note` and `delete_note` signal every open listen stream in the isolate, not just the owner's. The signal carries no note data.

## Project defence

Video link: https://drive.google.com/file/d/16wXzmewmS_D8kLA_IGH73mPcIkp6o8EB/view

## Reflection

- What I learned: My MCP server is an OAuth resource server: a missing token gets a 401 that points clients to sign-in, and the user ID, company and role must come from the verified token (role checked on every call), never from a tool argument, so each company's and user's notes stay apart.
- What was hard and how I got past it: Setting up Better Auth with D1, its MCP plugins and the schema migrations had many moving parts; I followed the plan step by step, applied the migrations with npx auth generate, and tested ChatGPT's sign-in on the deployed URL instead of npm run dev.
- What I will learn next on my own: I will read book sections 18.6 (checking a token's audience) and 18.10 (where the tenant comes from), and the Enterprise-Managed Authorization docs, to understand how companies control which employees connect.
