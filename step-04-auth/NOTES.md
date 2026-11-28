# Step 04 Notes: Authorization with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.awaismudasir10.workers.dev/mcp

**Project defence video:** _(add the link here after recording; milestone 1 ends at this step)_

The notes server is now behind OAuth sign-in. Every user belongs to a company (tenant) with a role (`member` or `admin`), and each user sees only their own notes.

## How sign-in works

1. Claude or ChatGPT calls `/mcp` with no token and gets **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. The client reads that document, finds the authorization server (`/api/auth`) and its metadata (`/.well-known/oauth-authorization-server/api/auth`).
3. The client registers itself: with a **Client ID Metadata Document** (its `client_id` is an HTTPS URL, `client_id_metadata_document_supported: true`), or, as the fallback the spec still allows, **Dynamic Client Registration** (`/api/auth/oauth2/register`). The server supports both, and each client picks the one it supports; the request log on the `oauthClient` table shows which one was used (a URL `client_id` means CIMD).
4. The person signs in (or creates an account) on `/sign-in`, then allows access on `/consent`.
5. The client exchanges the code (with PKCE) for a JWT access token bound to the audience `https://learn-mcp-step-04.awaismudasir10.workers.dev/mcp`, carrying `sub` (user) and `https://learn-mcp.dev/org_id` (company).
6. On every `/mcp` call the server verifies the token (signature against JWKS, issuer, audience, expiry, `azp`), then looks up the user's **current** membership and role in D1. A removed user gets 403 on the next call; a demoted admin loses admin tools on the next call.

## Better Auth config (`src/auth.ts`)

| Option | Why |
| --- | --- |
| `database: env.AUTH_DB` | D1 holds auth data only: users, sessions, companies, members, OAuth clients and tokens |
| `emailAndPassword` (min 8) | The sign-in method chosen for this step |
| `trustedOrigins: [BASE_URL]` | Sign-in from any other site is refused ("Invalid origin"), which stops CSRF |
| `rateLimit` (database storage) | 3 sign-in or sign-up attempts per 10 seconds per IP (`cf-connecting-ip`), counted in D1 because each Worker copy has its own memory |
| `disabledPaths: ["/token"]` | The MCP plugin serves `/oauth2/token`; Better Auth's other `/token` route is off |
| `jwt()` | Signs access tokens; public keys at `/api/auth/jwks` |
| `organization({ creatorRole: "admin" })` | Companies and roles; whoever creates a company is its admin |
| `user.create.after` hook | First sign-up creates a personal company with the user as admin |
| `session.create.before` hook | Sets the session's active company, which becomes the token's company |
| `mcp({ resource, loginPage, consentPage })` | OAuth 2.1 server for MCP; every token is bound to the `/mcp` resource |
| `allowDynamicClientRegistration`, `allowUnauthenticatedClientRegistration` | DCR fallback for clients without CIMD |
| `postLogin.consentReferenceId` | Ties the consent (and token) to the company chosen at sign-in |
| `customAccessTokenClaims` | Puts the company id in the token, so tools read it from the verified token, never from an argument |
| `cimd({ metadataProfile: "mcp-2026-07-28" })` | Client ID Metadata Documents, with a Workers transport: HTTPS only, no redirects, 5 s timeout, 64 KB limit |

## Per-user notes and roles

- KV keys: `org:<orgId>:user:<userId>:note:<noteId>`. Every tool and the `note://` resource only read that prefix, so another user's note id simply isn't found.
- `note://` resources are returned with `cacheScope: "private"`, so no shared cache can hand one user's note to another.
- `list_company_members` is admin-only and returns a clear `403 Forbidden` message to members.
- No tool, resource or prompt takes a user or company id as input.

## Security review (instruction 8)

| Area | Finding | Status |
| --- | --- | --- |
| Token validation | Signature, issuer, audience (`/mcp`), expiry and `azp` checked by `requireMcpAuth`; forged tokens get 401 | OK |
| Authority | Role and membership re-read from D1 on every request | OK |
| Redirect URIs | Registration rejects `http://` redirect URIs on non-loopback hosts | OK |
| CSRF | Sign-in from another origin returns 403 | OK |
| Brute force | No rate limit on sign-in (12 wrong passwords in a row were all accepted for checking) | **Fixed**: D1-backed rate limit, the 4th attempt in 10 s gets 429 |
| CORS | Browser preflight to `/mcp` got 401, so browser-based MCP clients couldn't connect | **Fixed**: `OPTIONS` answers 204; `/mcp`, discovery, token, register and JWKS allow `*` without credentials. Cookie routes (sign-in, consent) get no CORS |
| Phishing via open registration | Anyone can register a client, so a fake app could ask a user to allow access | **Reduced**: the consent page now shows the host the user will be sent back to and warns to allow only apps they added |
| Clickjacking | Sign-in and consent pages send `X-Frame-Options: DENY` and a strict CSP | OK |
| Secrets | `BETTER_AUTH_SECRET` set with `wrangler secret put`; locally in `.dev.vars` (git-ignored); `.dev.vars.example` has placeholders | OK |
| Email verification | Sign-up doesn't verify the email address | Known limit for this step (needs an email provider) |

## Run, test and deploy

```bash
cd step-04-auth
npm install --legacy-peer-deps
cp .dev.vars.example .dev.vars              # then put a long random secret in it
npx wrangler d1 migrations apply AUTH_DB --local
npm run dev
npm test                                    # 10 tests
# Production
npx wrangler d1 migrations apply AUTH_DB --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

To regenerate the auth schema after changing plugins: `npx auth@1.7.28 generate --config scripts/auth-cli.ts --output <file>.sql`, then copy only the new tables into a new `migrations/000N_*.sql`.

## Tests (`test/step04.test.ts`)

1. `/mcp` without a token returns 401 with the resource metadata URL.
2. A forged token returns 401.
3. Discovery metadata (resource, issuer, CIMD, registration endpoint).
4. Full flow: register, sign up, consent, token, notes tools; the new user is admin of a personal company.
5. CORS preflight answers 204.
6. Sign-in from another site is refused (CSRF).
7. Repeated failed sign-ins are rate-limited (429).
8. One user can't read, list, delete or attach another user's note.
9. A member can't call the admin-only tool.
10. A removed user is refused on the next call, even with a valid token.

## Optional SSO (instruction 9)

Not built in this step: it needs a test identity provider (Okta or Microsoft Entra ID). The plan, when one is available: add `@better-auth/sso`, link each company's OIDC or SAML provider to its organization, and keep our own roles for what each signed-in user may do. SSO only changes *how a person proves who they are* on `/sign-in`; the connector's OAuth flow and our tokens stay the same.

## Screenshots

- `claude.png`: saving and listing my own notes in Claude
- `claude-list-members.png`: admin-only `list_company_members` in Claude
- `chatgpt.png`: saving and listing my own notes in ChatGPT
- `chatgpt-list-members.png`: `list_company_members` in ChatGPT
- `inspector-list-notes.png`, `inspector-get-note-input.png`, `inspector-get-note.png`: notes tools in the MCP Inspector
- `inspector-list-members.png`: the admin tool in the Inspector
- `inspector-resource-read.png`: reading a `note://` resource
- `inspector-protocol.png`, `inspector-network.png`: protocol messages and HTTP requests to the deployed Worker
