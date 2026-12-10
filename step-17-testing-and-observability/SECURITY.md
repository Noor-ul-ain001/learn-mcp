# SECURITY.md: Stockroom sales assistant (step 16)

The threat model of this MCP server, each risk's fix, and the test that proves it. Written for a client's security questionnaire: every "fixed" line names a test in `test/` that fails if the fix is removed.

## 1. What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's business data (orders, customers, products, policies, playbook, reports, events) | Neon: shared tables with row-level security, or a dedicated database | The client's core data; one company must never see another's |
| Sign-in data (users, sessions, memberships, roles, OAuth clients, refresh tokens) | D1 (`learn-mcp-step-17-auth`) | Who may act, for which company, with what role |
| Per-user state (draft orders, write limits, webhook subscriptions with their secrets) | `UserState` Durable Objects, named `org:<orgId>:user:<userId>` | Small but private; webhook secrets sign deliveries |
| Secrets | Wrangler secrets (`BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY`), Hyperdrive configs (connector role password), `.env.owner` (owner passwords, local only) | Whoever holds one can sign tokens, forge confirmations or bypass RLS |
| The ability to act | Write tools, background jobs (queues, Workflows, tasks), webhooks | A wrong write is worse than a leak to some clients: it changes their books |
| Cost | Workers AI, Neon compute, queue and Workflow runs | A loop or a script can run up the bill |

## 2. Who might attack (attackers)

1. **An outsider with no account**, on the public `/mcp` URL and OAuth endpoints.
2. **A signed-in user of another company** who guesses ids, replays requests or tries to read shared caches.
3. **A member of the same company** trying to do an admin's work, or someone **removed or demoted** whose old token or background job is still running.
4. **Text in the data**: a customer name, an imported CSV row, a policy line, an event payload or a display name that contains instructions for the model (prompt injection). The attacker never talks to the server; the model reads their text.
5. **Another app holding a token** for a different service (a token issued for Stockroom's billing API, say) that replays it here.
6. **A compromised or careless client**: a host that skips confirmation prompts, or a model that calls tools in a loop.
7. **Ourselves**: a secret committed to git, printed in a log, or returned in a tool result.

## 3. Entry points

| Entry point | Who reaches it | Guard |
| --- | --- | --- |
| `POST /mcp` (tools, resources, skills, tasks, events) | Anyone with a token | `src/mcp-auth.ts`: signature, issuer, audience, expiry, scopes; then the tenant context from the database |
| `/api/auth/*`, `/sign-in`, `/consent`, `/select-company`, `/accept-invitation` | Anyone | Better Auth, its rate limit on `cf-connecting-ip`, PKCE, consent page, verified email for invitations |
| `/.well-known/*` discovery | Anyone | Read-only, no data |
| Queue consumers (imports, events), Workflow steps, the Cron sweeper | Only Cloudflare, with messages the server wrote | Tenant envelope re-checked against the database before each consequential step |
| Outbound webhooks | The server, to subscriber URLs | URL check (https, no private or local addresses), handshake, signed deliveries |
| Widgets (`ui://` resources) | Rendered in the host's sandboxed iframe | Data shown as text by React (escaped), no HTML from data, no tool the server doesn't check itself |

## 4. Top risks, ranked, with fix and proof

Ranked by likelihood times impact for this server.

| # | Risk | Fix | Proved by |
| --- | --- | --- | --- |
| 1 | **Cross-tenant read or write** (guessed ids, a forged company, a dedicated company falling back to the shared database) | The company comes only from the verified token; RLS with `USING` and `WITH CHECK` on every tenant table, set per transaction; tools also filter by `org_id`; the tenant router never falls back | `test/isolation.test.ts`, `test/data-matrix.test.ts` (every table with `org_id` has forced RLS and one policy, including the new `tool_audit`) |
| 2 | **Prompt injection through data** turns a read into a write | Read results end with an untrusted-data note and carry `_meta["stockroom/untrusted-data"]`; but the real control doesn't depend on the model: writes need the `stockroom:write` scope, the role read from the database, and destructive ones need the user to type a confirmation | `hardening.test.ts` › "marks read results as data, and an injected customer name can't cause a write"; `skills.test.ts` (injected playbook text) |
| 3 | **A destructive call the user didn't mean** (a model's mistake, an injection, a host that skips prompts) | `remove_member`, `clear_draft` and replacing a policy document return `input_required` with a form-mode elicitation; the user types the email, `CLEAR` or the document id. Clients without elicitation get the two-call fallback with a sealed `confirmation_token` | `hardening.test.ts` › "confirmations for destructive tools" |
| 4 | **A replayed or altered confirmation** | `requestState` and `confirmation_token` are sealed with `createRequestStateCodec` (HMAC-SHA256, key `CONFIRM_STATE_KEY`), bound to company and user, carrying the tool name and a SHA-256 of the arguments, valid 5 minutes; the SDK verifies `requestState` before the tool runs | `hardening.test.ts` › replays by Carol (shared) and Bob (dedicated), other arguments, a tampered token, a made-up token, an expired token, a changed `requestState` |
| 5 | **A token for another service, an expired token, another issuer** | `requireMcpAuth` checks signature, issuer, audience (`<url>/mcp`) and expiry; the JWT plugin's own `/token` route is off, so a session JWT can't pose as an access token | `hardening.test.ts` › a token signed with this server's own key but for another audience is refused (with a correctly scoped control token accepted); `auth.test.ts` |
| 6 | **Over-powerful clients** | Scopes `stockroom:read` (every request) and `stockroom:write` (every tool with `readOnlyHint: false`, `events/subscribe`, `tasks/update`, `tasks/cancel`), checked in the auth guard before any tool runs; 403 with an `insufficient_scope` challenge naming both scopes so a client can step up | `hardening.test.ts` › no-scope token, read-only token refused on `create_order`, and the write-tool list matches every tool's annotations |
| 7 | **Stale authority**: a removed or demoted user, or their long job | Role and membership read from D1 on every request; every queue message, Workflow run, task and event delivery re-checks membership and role right before each consequential action; scheduled work runs as its own service identity (`events` sweeper) | `auth.test.ts` (demotion, removal), `imports.test.ts` (demoted mid-run), `reports.test.ts` (demoted before publish), `tasks.test.ts` (removed while waiting), `events.test.ts` (removed subscriber) |
| 8 | **Oversized or malformed input** | Zod 4 schemas with lengths, ranges, enums and formats on every tool; SQL only with parameters; a read-only transaction for read tools | `hardening.test.ts` › "input validation"; `query-check.test.ts` |
| 9 | **Secrets leaking** into code, logs, errors or results | Secrets only in Wrangler secrets and git-ignored files; logs carry ids and error classes, never messages, arguments or tokens; tool errors are written for the model and hold no internals | `hardening.test.ts` › logs and results never contain the access token, `BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY` or a connection string |
| 10 | **Abuse and cost** (a script or a model loop) | Per-user limits: 120 tool calls a minute (`TOOL_CALLS` rate-limit binding), 20 writes a minute (`UserState`), Better Auth's sign-in limit per IP; the limiters fail closed | `user-state.test.ts` (write limit), `security.test.ts` (sign-in limit) |
| 11 | **No record of who did what** | `tool_audit` in Neon: one row per write-tool call (company, user, request id, tool, outcome, reason, duration), insert-only for the connector role; one `tool_call` log line for every call | `hardening.test.ts` › "audit log and secrets" |
| 12 | **Hostile text in a widget** | React renders data as text (no `dangerouslySetInnerHTML`); widgets call only server tools that check everything again, so hiding a button protects nothing and isn't relied on | `widgets.test.ts` |
| 13 | **Webhook abuse** (SSRF to private addresses, forged deliveries) | https only, private and local addresses refused, a handshake before saving, Standard Webhooks signatures | `events.test.ts` › "refuses unsafe URLs, bad secrets and endpoints that fail the handshake" |

## 5. Tokens: what is checked, and where

- **Signature, issuer, audience, expiry:** `requireMcpAuth` (Better Auth MCP plugin), configured in `src/mcp-auth.ts` with `resource = <BETTER_AUTH_URL>/mcp`.
- **Scopes:** `requiredScopes: ["stockroom:read"]` there too, and `stockroom:write` for write calls, read from the JSON-RPC body before it reaches the MCP handler (`src/security/scopes.ts`).
  - MCP SDK v2's `requireScopes()` does the same kind of check: it compares the token's scopes with a fixed list for every request. It can't know which tool a call names, and it knows nothing about roles. So we kept the check in our own guard, where the tool name is known. The role check (admin or member) stays in each tool, against the database.
- **No passthrough:** no tool sends the user's token anywhere. Workers AI is called through its binding, Neon through Hyperdrive, and webhooks are signed with the subscriber's own secret.

## 6. Confirmations: exactly what is sealed

`src/security/confirm.ts`, using MCP SDK v2's `createRequestStateCodec`:

| Part | Value | Stops |
| --- | --- | --- |
| HMAC key | `CONFIRM_STATE_KEY` (Wrangler secret, at least 32 bytes) | Forging a confirmation |
| `bind(ctx)` | `"<orgId>\0<userId>"` from the verified token and membership | Another user, or the same user in another company |
| payload `tool` | The tool's name | Using a `clear_draft` confirmation for `remove_member` |
| payload `args` | SHA-256 of the canonical JSON of the arguments, without `confirmation_token` | Confirming one person and removing another |
| payload `phrase` | What the user must type | A model answering the form itself |
| expiry | 5 minutes | A confirmation found later in a log or transcript |

The payload is signed, not encrypted, so it holds only a hash of the arguments. Forms never ask for passwords, tokens or payment details.

## 7. Secrets and how to rotate them

| Secret | Where | Rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret | `npx wrangler secret put BETTER_AUTH_SECRET` with a new random value. Sessions and signed OAuth queries stop working, so users sign in again. Access tokens are signed by the JWKS key, not by this secret |
| JWKS signing key | D1 `jwks` table (private key encrypted with `BETTER_AUTH_SECRET`) | Delete the row so a new key is made. Every access token is then refused, and clients refresh or reconnect |
| `CONFIRM_STATE_KEY` | Wrangler secret | `npx wrangler secret put CONFIRM_STATE_KEY`. Confirmations in flight (5 minutes at most) are refused and asked again |
| Connector role password (`stockroom_app`) | Inside each Hyperdrive config | Set a new password on the branch, then `npx wrangler hyperdrive update <id> --origin-password ...`. Never rerun `db:connector` against production |
| Owner password | `.env.owner` (local, git-ignored) | Reset it in the Neon console, then update `.env.owner` |
| Webhook secrets | Chosen by each subscriber, kept in their `UserState` | The subscriber subscribes again with a new secret |

If any secret is ever committed or pasted somewhere public, **rotate it at once**. Deleting the commit doesn't help, because the history keeps it.

## 8. Known limits

- The untrusted-data note is guidance for the model, not a control; the controls are scopes, roles and confirmations.
- Workers Logs keep the `tool_call` lines for a few days only; `tool_audit` in Neon is the durable record. Step 17 adds traces and alerts.
- Claude and ChatGPT don't yet show the `stockroom:write` step-up flow in every case. A client that connected with read only must reconnect to write.
- Confirmations cover the three destructive tools. `approve_report` publishes, but an admin's approval is already its own confirmation step (step 13).
