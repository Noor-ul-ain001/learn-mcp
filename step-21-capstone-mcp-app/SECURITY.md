# SECURITY.md: Stockroom Inventory

The threat model of this MCP server, each risk's fix, and the test that proves it. It is written for a client's security questionnaire: every "fixed" line names a test in `test/` that fails if the fix is removed.

## 1. What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's inventory: suppliers and their terms, products and costs, stock history, purchase orders | Neon, in shared tables with forced row-level security | It is the client's core data. One company must never see another's, and stock history must never be rewritten |
| Sign-in data: users, sessions, memberships, roles (manager = admin, staff = member), OAuth clients and tokens | D1 (`learn-mcp-step-21-auth`, and `-staging-auth`) | It decides who may act, for which company, and in which role |
| Per-user state: the draft purchase order and the write limit | `UserState` Durable Objects, named `org:<orgId>:user:<userId>` | Small but private |
| Money: approving a purchase order, and upgrading the plan | Purchase orders in Neon, and Stripe (test mode) | A wrong approval spends the company's money. A forged plan change gives away the product |
| Secrets | Wrangler secrets (`BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`), the connector password inside Hyperdrive, and `.env.owner` (local only) | Whoever holds one can sign tokens, forge confirmations, change plans or bypass row-level security |
| Cost | Neon compute, Workflow runs, Durable Object calls | A loop or a script can run up the bill |

## 2. Who might attack

1. **An outsider with no account**, on the public `/mcp` URL, the OAuth endpoints or the Stripe webhook.
2. **A signed-in user of another company** who guesses SKUs or PO numbers, replays requests, or names another company in an argument.
3. **A staff member** trying to do a manager's work (approve, cancel, change the catalogue). Also someone **removed or demoted** whose purchase order is still waiting in its Workflow.
4. **Text in the data.** A supplier's terms pasted from their email, a product name, or a stock note can contain instructions for the model (prompt injection). The attacker never talks to the server; the model reads their text.
5. **A token for another service** replayed here.
6. **A careless client or model.** A host that skips confirmation prompts, or a model that calls tools in a loop.
7. **Ourselves.** A secret committed to git, printed in a log or returned in a result.

## 3. Entry points

| Entry point | Who reaches it | Guard |
| --- | --- | --- |
| `POST /mcp` | Anyone with a token | `src/mcp-auth.ts` checks the signature, issuer, audience, expiry and scopes, then builds the tenant context from the database |
| `/api/auth/*` and the sign-in, consent, select-company and accept-invitation pages | Anyone | Better Auth, with its rate limit, PKCE, a consent page and a verified email for invitations |
| `POST /billing/webhook` | Stripe (and anyone else) | A Stripe signature over the raw body, a timestamp window, test mode only. The company comes from the server's own record of the Checkout session, never from the event's metadata |
| `/billing/plans`, `/privacy`, `/terms` | Anyone | Read-only, no script, no form, and a strict CSP |
| The purchase-order Workflow | Only Cloudflare, with runs the server started | The tenant envelope, with membership, role and plan re-checked before each consequential step |
| Widgets (`ui://` resources) | The host's sandboxed iframe | Data is rendered by React as text. Widgets call only server tools, and those tools check everything again |

## 4. Top risks, ranked, with fix and proof

| # | Risk | Fix | Proved by |
| --- | --- | --- | --- |
| 1 | **Cross-tenant read or write** (a guessed SKU or PO number, a company named in an argument, a cursor from another company) | The company comes only from the verified token. Row-level security is forced on every table with `org_id`, with `USING` and `WITH CHECK`, set per transaction. Tools also filter by `org_id`. "Not found" is worded the same for another company's row as for a missing one | `tenancy/cross-tenant.test.ts`, `data-matrix.test.ts`, `widgets.test.ts` (calls a widget makes back) |
| 2 | **A purchase order sent without a real manager's approval** | `decide_purchase_order` is for managers only (the role is read from D1 on the call), and approving means typing the PO number (form elicitation, or a sealed two-call token). The Workflow then reads the approver's role **again** right before sending. It also checks that the requester is still a member and that the plan still includes purchasing | `purchasing.test.ts` › staff can't approve, a manager demoted after pressing approve doesn't send it, a removed requester's order is never sent; `billing.test.ts` › an order approved after the plan ended is not sent |
| 3 | **Prompt injection through data** turns a read into a write | Read results end with an untrusted-data note and carry `_meta["stockroom/untrusted-data"]`. The real controls don't depend on the model: writes need `stockroom:write` and the role, and approving, cancelling or removing need the user to type the confirmation | `hardening.test.ts` › "injected supplier terms can't cause a write", and "a stock note written by a user is marked as data" |
| 4 | **Rewriting history**: stock quietly changed, a purchase order deleted | The connector role has no UPDATE or DELETE on `stock_movements`, and no DELETE on any business table. A correction is a new movement with a note. Receiving the same delivery twice adds nothing (a unique key per PO line) | `connector-role.test.ts` › can't delete or rewrite stock history or delete a purchase order; `purchasing.test.ts` › receiving again adds nothing |
| 5 | **A destructive call the user didn't mean** | `decide_purchase_order` (approve), `cancel_purchase_order`, `clear_po_draft` and `remove_member` return `input_required` with a form, and the user types the PO number, `CLEAR` or the email. Clients without elicitation get the two-call fallback | `hardening.test.ts` › "confirmations for destructive tools" |
| 6 | **A replayed or altered confirmation** | `requestState` and `confirmation_token` are sealed with HMAC-SHA256 (`CONFIRM_STATE_KEY`), bound to the company and user, and carry the tool name and a hash of the arguments. They are valid for 5 minutes | `hardening.test.ts` › replay by another company's admin, other arguments, a tampered state, an expired token |
| 7 | **A forged plan change** | A plan changes only in the webhook, after a verified signature, for the company the server recorded for that Checkout session. Each event is applied once, and an older event can't undo a newer one. The plan comes from the price's lookup key, never from metadata | `billing.test.ts` › "the Stripe webhook" |
| 8 | **A token for another service, expired, or from another issuer** | `requireMcpAuth` checks the signature, issuer, audience (`<url>/mcp`) and expiry | `hardening.test.ts` › "tokens"; `auth.test.ts` |
| 9 | **Over-powerful clients** | Scopes: `stockroom:read` on every request, and `stockroom:write` for every tool with `readOnlyHint: false`, checked before any tool runs. A missing scope gets 403 with an `insufficient_scope` challenge | `hardening.test.ts` › read-only token refused on `create_purchase_order`, and the write-tool list matches the annotations |
| 10 | **Oversized or malformed input** | Zod 4 schemas with lengths, ranges, enums and formats (SKU and PO-number patterns) on every tool, and strict objects on writes, so a price can't be slipped in. SQL uses parameters only | `tool-contract.test.ts` › "rejects input outside the schema"; `hardening.test.ts` › "input validation" |
| 11 | **Secrets leaking** | Secrets live only in Wrangler secrets and git-ignored files. Logs carry ids and error classes, never arguments or tokens | `hardening.test.ts` › "audit log and secrets" |
| 12 | **Abuse and cost** | 120 tool calls a minute per user (rate-limit binding), 20 writes a minute per user (`UserState`), and monthly units per company (`CompanyUsage`), each failing closed | `user-state.test.ts`, `billing.test.ts` › twenty calls at once take exactly what is left |
| 13 | **No record of who did what** | `tool_audit` in Neon: one row per write call, insert-only for the connector role. Purchase orders also keep who raised, decided and sent them | `hardening.test.ts` › "audit log and secrets" |

## 5. Confirmations: exactly what is sealed

`src/security/confirm.ts`, with MCP SDK v2's `createRequestStateCodec`:

| Part | Value | Stops |
| --- | --- | --- |
| HMAC key | `CONFIRM_STATE_KEY` | Forging a confirmation |
| `bind(ctx)` | `"<orgId>\0<userId>"` from the verified token | Another user, or the same user in another company |
| payload `tool` | The tool's name | Using a `clear_po_draft` confirmation to approve an order |
| payload `args` | SHA-256 of the arguments, without the token | Confirming PO-0007 and approving PO-0008 |
| payload `phrase` | What the user must type (the PO number, `CLEAR`, the email) | A model answering the form itself |
| expiry | 5 minutes | A confirmation found later in a transcript |

## 6. Secrets and how to rotate them

| Secret | Rotate |
| --- | --- |
| `BETTER_AUTH_SECRET` | `npx wrangler secret put BETTER_AUTH_SECRET --env production`. Sessions end, and users sign in again |
| `CONFIRM_STATE_KEY` | `npx wrangler secret put CONFIRM_STATE_KEY --env production`. Confirmations in flight are asked again |
| `STRIPE_SECRET_KEY` | Roll the key in the Stripe Dashboard (test mode), then `wrangler secret put` |
| `STRIPE_WEBHOOK_SECRET` | Roll the endpoint's signing secret in Stripe, then `wrangler secret put` |
| Connector password (`stockroom_app`) | Set a new password on the branch, then `npx wrangler hyperdrive update <id> --origin-password ...` |
| Owner password | Reset it in the Neon console, then update `.env.owner` |

If a secret is ever committed or pasted anywhere public, rotate it at once. Deleting the commit doesn't help.

## 7. Known limits

- The untrusted-data note is guidance for the model, not a control. The controls are scopes, roles, confirmations and the Workflow's re-checks.
- "Sent to the supplier" means the order's status is `sent`, with an expected date. This version doesn't email the supplier: the manager forwards the order. Emailing would add an outbound channel to secure (a verified sender, and supplier addresses that only managers can change).
- Workers Logs keep `tool_call` lines for a few days only. `tool_audit` in Neon is the lasting record.
- The dedicated-database tier from step 7 is not offered in this product. Its router still refuses, rather than falling back, if a company is ever pointed at a missing database (`cross-tenant.test.ts`).
