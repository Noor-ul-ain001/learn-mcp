# Step 06 Notes: Neon in production

**Live MCP URL:** https://learn-mcp-step-06.awaismudasir10.workers.dev/mcp

## How I set it up

| Piece | What it is |
|---|---|
| Neon branches (project `step5`) | `step-05` → `step-06` (production, where Hyperdrive points) → `step-06-dev` (local development and tests) |
| Owner role `neondb_owner` | Runs migrations, the seed and `npm run sql`. It has BYPASSRLS, so the Worker never uses it. It sits in `.env` as `OWNER_DATABASE_URL` |
| Connector role `stockroom_app` | I created it with SQL in `0006_app_role.sql`, not in the Neon console, because console roles join `neon_superuser`. It can SELECT, INSERT, UPDATE and DELETE business rows and read `staging.flat_sales`. It cannot create tables, TRUNCATE or read `schema_migrations`, and it has no BYPASSRLS and is not a superuser. `scripts/app-role-password.ts` sets its password, which is never committed |
| Hyperdrive `learn-mcp-step-06` | Sits in front of `step-06` as `stockroom_app`, with **query caching off**, and is bound as `HYPERDRIVE`. My account was at its limit of 10 configs, so I updated an old config with this name from an earlier attempt instead of making a new one |
| Local | `wrangler dev` and the tests read `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.env`, which is the connector role on `step-06-dev` |

```bash
npm run migrate          # owner, step-06-dev (from .env)
npm test                 # all tests, then the data matrix again in app-layer mode
npm run dev / npm run deploy
```

**What pooling changes.** Before this step every request opened its own connection to Neon, which meant TCP, TLS and a login, several round trips across the world. Hyperdrive keeps warm connections next to the Worker so a request can reuse one. That is faster, and Neon sees a few pooled connections instead of one per request. My code still opens and closes a `pg` Client per request, and Hyperdrive makes that cheap.

**Why I turned caching off (lesson 19.9).** Hyperdrive's cache keys on the SQL text and its parameters. With row level security, the company is set separately by `set_config`, which the cache cannot see. Two companies running the same query would share one cache entry, and company B could be handed company A's rows.

## My tools

| Tool | What it does |
|---|---|
| `list_orders` | Lists orders newest first, one line each, with optional filters `from` and `to`, `customer` and `product`. It pages with a keyset cursor (`(order_date, order_id) < cursor`), 1 to 50 per page |
| `get_sales_summary` | Gives revenue, orders and units by month, product or customer, plus the overall total, for an optional date range. It uses the same revenue formula as `answer_business_question` |
| `create_order` | Creates an order for one customer with 1 to 20 lines, in one transaction. It copies each product's current `list_price` into `unit_price` and takes the next `SO-n` number under a per company advisory lock. Its hints are `readOnlyHint: false, destructiveHint: false, idempotentHint: false`. It rejects unknown names, a future date, duplicate lines and a quantity below 1 |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members` | Carried over from step 5 |

## Row level security (`0007_row_level_security.sql`)

On all 5 business tables I turned on `ENABLE` and `FORCE ROW LEVEL SECURITY`, with the policy `tenant_isolation FOR ALL TO stockroom_app USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (same)`. When no company is set, `current_setting(..., true)` is NULL, so nothing is visible.

`forTenant(caller, fn)` in `src/db.ts` is the only way into the database, because I do not export `withDb`. It runs BEGIN, then `set_config('app.tenant_id', $1, true)` with the company from the verified token as a parameter, then the tool's queries, then COMMIT, or ROLLBACK on any error. Every tool goes through it. My queries still keep `WHERE org_id = $1` as a second wall.

### Gaps I closed (lesson 19.10)

A customer or product from another company gets exactly the same "not found" message as one that does not exist, and I test that. A test also checks that the connector cannot run any SECURITY DEFINER function, read a view that is not `security_invoker`, or read a materialized view. I revoked TRUNCATE from `stockroom_app`, `neondb_owner` and PUBLIC, because row level security does not apply to TRUNCATE. Finally, `logDbError` logs only the error code, table, constraint and message, never Postgres' `detail`, which contains row values, and the model only ever gets a short, general message.

## My data matrix (`test/data-matrix.test.ts`, lesson 19.12)

I set up two companies, Alpha and Bravo, each with one clearly named row in every table. Acting as Alpha, the test calls every tool (all 10 business questions, all 4 comparisons, and list, summary and create) and touches every table as the connector role. Nothing of Bravo may appear, Alpha's data must be complete, no company set must mean no rows, and Bravo's rows must not be updated, deleted or written into.

It runs twice. In the **normal** run the Worker's Hyperdrive uses the connector role, so row level security is on (48 tests). In the **app layer** run (`vitest run --mode app-layer`) the Worker gets the owner role, which bypasses row level security, so only my own `WHERE org_id = $1` keeps the companies apart (23 tool tests, and the database tests are skipped).

### Bugs I planted on purpose (each one added, run, then removed)

| Bug | Normal run | App layer run |
|---|---|---|
| 1. `best_customers` with no company filter (`WHERE $1::text IS NOT NULL`) | passed, because row level security hid the leak | **caught**: Alpha saw "Bravo Customer" and 10 rows |
| 2. A `categories` policy with `WITH CHECK (true)` | **caught**: Alpha could insert a category for Bravo and move a row into Bravo | skipped, because it is a database layer test |
| 3. `list_orders` run outside `forTenant` | **caught**: with no company set, Alpha saw 0 orders | passed, because the WHERE clause still filtered |

Each layer catches what the other misses, which is why I keep both.

## My tests

`test/step06.test.ts` has 21 tests. They cover the auth, security and roles from step 4, the step 5 tools, pagination with no repeats or gaps, filters, summaries, errors the model can recover from, `create_order` (the price copy, nothing saved on a bad name, a future date, duplicates, and two orders at once getting different numbers) and cross tenant checks. The tests set up and clean their own data with the owner role.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
