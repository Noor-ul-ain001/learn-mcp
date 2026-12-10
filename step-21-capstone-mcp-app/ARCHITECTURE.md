# ARCHITECTURE.md: the boundaries of the Stockroom Inventory MCP server

When coding agents write most of the code, nobody reads every line, so we govern the **shape** of the server instead (book lesson 15.10). These are its boundaries. `scripts/check-architecture.sh` checks each rule a search can check, and CI runs it on every push.

**How rules change:** an agent may *propose* a change to a rule, but a rule and the code it governs never change in the same commit. Change the rule first, in its own commit, with the reason; then the code.

## The modules

```
src/index.ts          routes: /api/auth (Better Auth), the sign-in pages, /billing (plans, webhook), /mcp (guarded)
src/mcp-auth.ts       the /mcp guard: token (issuer, audience, expiry, scopes), then the tenant context
src/tenant.ts         the tenant context, membership checks, and the ONLY key/name builders (org:<orgId>:...)
src/db.ts             the ONLY door to Postgres: the tenant router, the transaction, the connector role, set_config
src/server.ts         builds one McpServer per request and registers everything
src/inventory/        the core's queries: stock levels from movements, reorder needs, purchase orders
src/purchasing/       the approval Workflow (one run per purchase order) and the writes it makes
src/security/         scopes, sealed confirmations, the audit log, the per-call guard
src/billing/          plans, the per-call meter, Stripe (test mode), the webhook, the public pages
src/observability/    structured logs and spans
src/tools/            one file per tool family; business logic, no infrastructure
src/state/            the UserState (draft PO, write limit) and CompanyUsage Durable Objects, and the only code that names them
src/widgets/          ui:// resources and the shared contracts (Zod) between tools and widgets
widgets/              the React widgets, bundled to dist/widgets
```

## The rules

| # | Rule | Why | Checked by |
| --- | --- | --- | --- |
| R1 | Only `src/db.ts` imports the Postgres driver (`pg`) | One place decides how a connection is made, so no tool can skip the connector role or row-level security | `check-architecture.sh` |
| R2 | Only `src/db.ts` opens a transaction, takes the connector role (`SET LOCAL ROLE`) or sets the tenant (`app.tenant_id`) | The tenant is set once, per transaction, from the verified token, never from input | `check-architecture.sh` |
| R3 | Only `src/db.ts` reads the Hyperdrive bindings (`HYPERDRIVE`, `TENANT_DB_*`) | The tenant router can't be bypassed, and a dedicated company never falls back to the shared database | `check-architecture.sh` |
| R4 | Durable Object names are made only in `src/state/user-state-client.ts`, from the verified tenant | A model can't open another user's draft by naming it | `check-architecture.sh` |
| R5 | The `org:` key prefix is written only by the tenant helpers in `src/tenant.ts` | Every KV key, object name and log key starts with the company, built one way | `check-architecture.sh` |
| R6 | Only `src/settings.ts` uses the `TENANT_CACHE` KV namespace | One cache, keyed with `tenantKey`, invalidated in one place | `check-architecture.sh` |
| R7 | `BETTER_AUTH_SECRET` is read only in `src/auth.ts` | Secrets have one reader each, so a leak has one place to look | `check-architecture.sh` |
| R8 | `CONFIRM_STATE_KEY` is read only in `src/security/confirm.ts` | The same | `check-architecture.sh` |
| R9 | No tool input (in `src/tools`, or a widget contract) takes a company or user id | The company and user come only from the token | `check-architecture.sh`, and `test/tool-contract.test.ts` |
| R10 | Widgets import from `src/` only the shared contracts (`src/widgets/contracts.ts`) | A widget runs in the host's iframe; server code must never be bundled into it | `check-architecture.sh` |
| R11 | Every query filters by `org_id` itself, and runs inside `forTenant`/`withTenant` | Row-level security is the safety net, not the only filter | Tests: `data-matrix.test.ts`, `tenancy/cross-tenant.test.ts` |
| R12 | Background work re-checks membership and role before each consequential action | A removed or demoted user's purchase order must not be sent | Tests: `purchasing.test.ts` (demoted approver, removed requester), `billing.test.ts` (plan ended while waiting) |
| R13 | Every tool registration goes through the guard (rate limit, audit, untrusted note), the plan meter and the write limit | A tool added later can't forget them, or be used for free | `src/server.ts` installs all three wrappers before any tool; `hardening.test.ts`, `billing.test.ts` |
| R14 | `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are read only in `src/billing/stripe.ts` | One reader per secret; it is also where test mode is enforced | `check-architecture.sh` |
| R15 | A company's plan changes only in the Stripe webhook (`src/billing/webhook.ts`, through `applyStripeEvent`), after a verified signature, from the company the server recorded for that Checkout session | No tool, widget or model can grant a plan | `billing.test.ts` |

Rules R11 to R13 and R15 are about behaviour, which a search can't prove: the tests do.

## What the check can't catch

The top comment of `scripts/check-architecture.sh` lists these:

- **Patterns built at run time:** a rule broken by building the pattern from pieces is missed.
- **Re-exports:** code re-exported from an allowed file is missed.
- **Comments:** code on a comment line is skipped.
- **Behaviour:** the check finds names, not behaviour. The tests prove behaviour.
