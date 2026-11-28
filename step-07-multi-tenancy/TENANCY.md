# TENANCY.md: how Stockroom's server keeps companies apart

Stockroom serves many small distributors on a shared plan and one large retailer that wants its own database and its own sign-in. This record compares the three ways to keep tenants' data apart, states the choice for this server, and lists every place the server touches company data.

Sources: book lessons 18.9, 18.10, 18.12, 18.14, 19.7, 19.9, 19.11 and 19.12, and the [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy).

## 1. The three isolation models

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database / Neon project per tenant** (silo) |
|---|---|---|---|
| **Isolation** | Logical. Every row has `org_id`, and forced row-level security hides other companies' rows even if a query forgets its filter. A bug in the policy or a role with `BYPASSRLS` breaks it for everyone | Stronger. Tables are separate, but they share one database, one set of roles and one `search_path`, and a wrong `search_path` is a leak | Strongest. Separate storage, roles and connection strings. A bug in one company's queries cannot reach another's data |
| **Cost** | Lowest. One database, one Hyperdrive config, Neon scales to zero once for everybody | Medium. One database, but per-tenant catalog growth and per-schema maintenance | Highest. One database (or project), one Hyperdrive config and one compute per tenant. Hyperdrive configs are capped per account (this account hit 10) |
| **Migrations** | Run once | Run N times (once per schema), and a failure halfway leaves schemas at different versions | Run N times across databases. Needs a runner that loops every tenant database and records each one's version |
| **Noisy neighbours** | One heavy company slows everyone. Handled with per-company limits | Same compute, same problem | None. Each tenant has its own compute and can be sized separately |
| **Backups and restore** | One backup. Restoring a single company means a filtered restore by `org_id` | Restore one schema, possible but fiddly | Restore or branch one tenant's database on its own, easy with Neon branching |
| **Compliance** | Hard to promise "your data is physically separate" or a specific region per customer | Partly | Easy. Its own database, region, keys and deletion: the answer enterprise procurement wants |
| **Onboarding** | Insert a row | Create a schema and run migrations | Create a database, a Hyperdrive config and run migrations |

## 2. Decision

- **Shared tier (default): shared schema with row-level security.** All small distributors share the tables on the `step-07` Neon branch. RLS is `ENABLE`d and `FORCE`d on every business table, with the policy `org_id = current_setting('app.tenant_id', true)` for `USING` and `WITH CHECK`. The company is set per transaction with `set_config(..., true)` through one helper (`forTenant`). The connector role `stockroom_app` has no `BYPASSRLS`, and Hyperdrive query caching is off.
- **Enterprise tier: a dedicated Neon database per company.** The large retailer gets its own Neon database with the same schema and the same RLS policies (defence in depth), behind its own Hyperdrive config. Chosen for compliance, noisy-neighbour protection and per-customer restore, which justify the extra cost for a customer who pays for it.
- **Not chosen: schema per tenant.** It adds migration and `search_path` risk without giving the compliance answer a dedicated database gives.
- **How it is wired.** The D1 table `tenant` holds each company's tier and, for enterprise, the name of its Hyperdrive binding (`TENANT_DB_ENTERPRISE` → database `stockroom_enterprise`). No row means shared. The router accepts only `TENANT_DB_*` bindings and fails closed: an enterprise company whose database can't be found gets an error, never the shared tables.
- **One data layer.** A tenant router turns the tenant context into the right database client. Tools never know which tier they run on. Migrations run across every tenant database with one script.

## 3. Where the company comes from

- The company (`orgId`) comes **only from the verified token**: the user picks it when they connect, and the token speaks for that company for its whole life. There is no switch-company tool; to work in another company, the user reconnects.
- On **every request**, membership and role are re-read from the `member` table in D1. A removed member is refused on the next call, and a demoted admin loses admin tools on the next call (closing the token-lifetime gap from lesson 18.14).
- No tool, resource or prompt accepts an `org_id` or `user_id` as input.
- The tenant context `{ orgId, userId, role, tier }` is resolved once per request and passed to every handler.

## 4. Every place this server touches company data

| Place | Today (copied from step 6) | Step 7 plan |
|---|---|---|
| `/mcp` auth check (`src/index.ts`) | Verifies the token, reads `orgId` from its claim, re-checks membership and role in D1 | Move into a `tenant` module that also resolves `tier` and returns one `TenantContext` |
| `list_orders`, `get_sales_summary`, `describe_schema`, `answer_business_question`, `compare_designs`, `create_order` | `forTenant(caller, …)` on the shared Hyperdrive, with `WHERE org_id = $1` as a second wall | Same code, but `forTenant` asks the tenant router for the client (shared or dedicated) |
| `list_company_members` (D1) | Admin only, `WHERE organizationId = caller.orgId` | Unchanged, but reads the tenant context |
| New `list_my_companies` | — | Lists the user's own memberships only, and says "reconnect to switch" |
| New `get_company_settings` / `update_company_settings` | — | Stored in Neon under RLS, cached in KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, cache cleared on update. Update is admin only |
| New `invite_member` / `remove_member` | — | Admin only, through Better Auth's organization plugin, scoped to the caller's company |
| Workers KV | Not used yet | Every key built with `tenantKey()` |
| Resources and prompts | None on this server since step 5 | Any added later read the tenant context, and caller-dependent results use `cacheScope: "private"` |
| Logs (`logDbError`) | Logs only code, table, constraint and message, never row values | Add `orgId` and `requestId` fields, built from the tenant context |
| Later steps (Durable Objects, Queues, Workflows, Tasks, Events) | — | `tenantObjectName(ctx)` for object names, and a `TenantEnvelope { orgId, userId, requestId }` on every message, re-checked by the handler |

## 5. Cross-tenant test results

Suite: `tests/tenancy/cross-tenant.test.ts`, run by `npm test`. Two companies: **Alpha** on the shared tier and **Bravo** on the enterprise tier (its own database). Each one's rows carry its name, so any leak is obvious. Every test runs in **both directions** (Alpha → Bravo and Bravo → Alpha).

**Result on 2026-11-28: 18 of 18 passed. Every attempt to cross was refused.**

| Attempt | What the test does | Result |
|---|---|---|
| Every read tool, with the other company's ids in the arguments | Calls `list_orders`, `get_sales_summary` (by customer, product, month), `describe_schema`, `get_company_settings`, `list_my_companies`, `list_company_members`, all 10 `answer_business_question` questions and all 4 `compare_designs` comparisons, each with `org_id`, `orgId`, `company_id`, `tenant` and `user_id` set to the other company | Refused: only own data returned, extra arguments ignored |
| The other company's names | `list_orders` filtered by the other company's customer and product | Refused: empty |
| Guessed order cursor | A forged `list_orders` cursor just past the other company's order id | Refused: only own orders |
| Write with the other company's names | `create_order` for the other company's customer and product | Refused: "Nothing was saved", row counts unchanged in both databases |
| Guessed resource URIs and prompt | `resources/read` on three made-up URIs with the other company's id, `prompts/get` with its id | Refused: nothing returned (the server has no resources or prompts) |
| KV cache keys | The other company changes its settings, and a value is planted under its KV key | Refused: own settings unchanged; keys are built only from the verified company |
| Remove the other company's member | `remove_member` with the other company's admin email | Refused: "not a member of your company"; the other admin still works |
| Query with its `WHERE` removed (shared and enterprise databases) | As `stockroom_app`, `SELECT` with no `WHERE` from every business table and `company_settings`, with the company set; then with the other company set, then with none | Refused by RLS: only the set company's rows; 0 rows for the other company or no company |
| Pick a company you don't belong to | Alpha, a member of two companies, tries to choose Bravo's company while connecting | Refused by the server (`organization/set-active`) |
| Access after removal | Alpha joins Charlie's company, connects to it, then Charlie removes Alpha | Refused on the next call (403); Alpha's own company still works |
| Forged or missing token | A token with a broken signature, and no token at all | Refused (401) |

Other tests that also guard tenancy: `test/tenant.test.ts` (tenant context, removed member, demoted admin, no tool takes a company or user id), `test/router.test.ts` (each tier reaches only its own database; a misconfigured enterprise tenant gets an error, never the shared tables), `test/company.test.ts` (settings, invite, switch, remove), and `test/data-matrix.test.ts` (run twice: under RLS, and again as the owner role so only the code's `WHERE org_id` protects the data).
