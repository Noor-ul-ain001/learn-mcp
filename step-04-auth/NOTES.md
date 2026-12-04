# Step 04 Notes: Authorization with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.awaismudasir10.workers.dev/mcp

**Project defence video:** _(I will add the link here after recording it, because milestone 1 ends at this step)_

In this step I put my notes server behind OAuth sign in. Every user now belongs to a company (a tenant) with a role, either `member` or `admin`, and each user sees only their own notes.

## How sign in works

1. Claude or ChatGPT calls `/mcp` with no token and gets **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. The client reads that document and finds my authorization server (`/api/auth`) and its metadata (`/.well-known/oauth-authorization-server/api/auth`).
3. The client registers itself. It can use a **Client ID Metadata Document**, where its `client_id` is an HTTPS URL (`client_id_metadata_document_supported: true`), or, as the fallback the spec still allows, **Dynamic Client Registration** (`/api/auth/oauth2/register`). My server supports both and each client picks what it supports. I can see which one was used in the `oauthClient` table, because a URL `client_id` means CIMD.
4. The person signs in or creates an account on `/sign-in`, then allows access on `/consent`.
5. The client swaps the code (with PKCE) for a JWT access token bound to the audience `https://learn-mcp-step-04.awaismudasir10.workers.dev/mcp`. The token carries `sub` (the user) and `https://learn-mcp.dev/org_id` (the company).
6. On every `/mcp` call my server verifies the token (the signature against JWKS, the issuer, audience, expiry and `azp`) and then looks up the user's **current** membership and role in D1. So a removed user gets 403 on their next call, and a demoted admin loses the admin tools on their next call.

## How I configured Better Auth (`src/auth.ts`)

| Option | Why I set it |
| --- | --- |
| `database: env.AUTH_DB` | D1 holds auth data only: users, sessions, companies, members, OAuth clients and tokens |
| `emailAndPassword` (min 8) | The sign in method I chose for this step |
| `trustedOrigins: [BASE_URL]` | Sign in from any other site is refused ("Invalid origin"), which stops CSRF |
| `rateLimit` (database storage) | 3 sign in or sign up attempts per 10 seconds per IP (`cf-connecting-ip`), counted in D1 because each Worker copy has its own memory |
| `disabledPaths: ["/token"]` | The MCP plugin serves `/oauth2/token`, so I turned off Better Auth's other `/token` route |
| `jwt()` | Signs the access tokens, with the public keys at `/api/auth/jwks` |
| `organization({ creatorRole: "admin" })` | Companies and roles, where whoever creates a company is its admin |
| `user.create.after` hook | A user's first sign up creates a personal company with them as admin |
| `session.create.before` hook | Sets the session's active company, which becomes the token's company |
| `mcp({ resource, loginPage, consentPage })` | The OAuth 2.1 server for MCP, with every token bound to the `/mcp` resource |
| `allowDynamicClientRegistration`, `allowUnauthenticatedClientRegistration` | The DCR fallback for clients without CIMD |
| `postLogin.consentReferenceId` | Ties the consent and the token to the company chosen at sign in |
| `customAccessTokenClaims` | Puts the company id in the token, so tools read it from the verified token and never from an argument |
| `cimd({ metadataProfile: "mcp-2026-07-28" })` | Client ID Metadata Documents with a Workers transport: HTTPS only, no redirects, a 5 second timeout and a 64 KB limit |

## Per user notes and roles

I store each note under the KV key `org:<orgId>:user:<userId>:note:<noteId>`. Every tool and the `note://` resource only read under that prefix, so another user's note id is simply not found. I return `note://` resources with `cacheScope: "private"`, so no shared cache can hand one user's note to someone else. `list_company_members` is only for admins and gives members a clear `403 Forbidden` message. No tool, resource or prompt takes a user or company id as input.

## My security review

| Area | What I found | Status |
| --- | --- | --- |
| Token validation | `requireMcpAuth` checks the signature, issuer, audience (`/mcp`), expiry and `azp`, and forged tokens get 401 | OK |
| Authority | Role and membership are read again from D1 on every request | OK |
| Redirect URIs | Registration rejects `http://` redirect URIs on hosts that are not loopback | OK |
| CSRF | Sign in from another origin returns 403 | OK |
| Brute force | There was no rate limit on sign in, and 12 wrong passwords in a row were all checked | **Fixed**: a rate limit stored in D1, so the 4th attempt within 10 seconds gets 429 |
| CORS | A browser preflight to `/mcp` got 401, so browser based MCP clients could not connect | **Fixed**: `OPTIONS` answers 204, and `/mcp`, discovery, token, register and JWKS allow `*` without credentials. The cookie routes (sign in and consent) get no CORS |
| Phishing through open registration | Anyone can register a client, so a fake app could ask a user for access | **Reduced**: the consent page now shows the host the user will be sent back to and warns them to allow only apps they added |
| Clickjacking | The sign in and consent pages send `X-Frame-Options: DENY` and a strict CSP | OK |
| Secrets | I set `BETTER_AUTH_SECRET` with `wrangler secret put`, keep it locally in `.dev.vars` (ignored by git), and commit only placeholders in `.dev.vars.example` | OK |
| Email verification | Sign up does not verify the email address | A known limit for this step, because it needs an email provider |

## How I run, test and deploy it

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

When I change plugins, I regenerate the auth schema with `npx auth@1.7.28 generate --config scripts/auth-cli.ts --output <file>.sql` and copy only the new tables into a new `migrations/000N_*.sql`.

## What my tests prove (`test/step04.test.ts`)

1. `/mcp` without a token returns 401 with the resource metadata URL.
2. A forged token returns 401.
3. The discovery metadata is correct (resource, issuer, CIMD and registration endpoint).
4. The full flow works: register, sign up, consent, token and the notes tools, and the new user is admin of a personal company.
5. A CORS preflight answers 204.
6. Sign in from another site is refused (CSRF).
7. Repeated failed sign ins are rate limited (429).
8. One user cannot read, list, delete or attach another user's note.
9. A member cannot call the admin tool.
10. A removed user is refused on the next call, even with a valid token.

## Single sign on (optional)

I did not build SSO in this step, because it needs a test identity provider such as Okta or Microsoft Entra ID. My plan for when I have one is to add `@better-auth/sso`, link each company's OIDC or SAML provider to its organization, and keep my own roles for what each signed in user may do. SSO only changes *how a person proves who they are* on `/sign-in`. The connector's OAuth flow and my tokens stay the same.

## My screenshots

`claude.png` shows me saving and listing my own notes in Claude, and `claude-list-members.png` shows the admin tool `list_company_members`. `chatgpt.png` and `chatgpt-list-members.png` show the same two things in ChatGPT. `inspector-list-notes.png`, `inspector-get-note-input.png` and `inspector-get-note.png` show the notes tools in the MCP Inspector, `inspector-list-members.png` shows the admin tool, and `inspector-resource-read.png` shows reading a `note://` resource. `inspector-protocol.png` and `inspector-network.png` show the protocol messages and HTTP requests to my deployed Worker.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
