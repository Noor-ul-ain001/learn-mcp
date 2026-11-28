# Step 06 Notes: Neon in production

**Live MCP URL:** https://learn-mcp-step-06.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Neon branches (project `step5`) | `step-05` → `step-06` (production, Hyperdrive points here) → `step-06-dev` (local dev and tests) |
| Owner role `neondb_owner` | Migrations, seed, `npm run sql`. Has BYPASSRLS, so the Worker never uses it. In `.env` as `OWNER_DATABASE_URL` |
| Connector role `stockroom_app` | Made by SQL in `0006_app_role.sql` (not the Neon console, whose roles join `neon_superuser`). Can SELECT/INSERT/UPDATE/DELETE business rows, read `staging.flat_sales`. Can't create tables, TRUNCATE, read `schema_migrations`, no BYPASSRLS, not superuser. Password set by `scripts/app-role-password.ts`, never committed |
| Hyperdrive `learn-mcp-step-06` | In front of `step-06` as `stockroom_app`, **query caching off**. Bound as `HYPERDRIVE`. (The account was at its 10-config limit, so the old config with this name from an earlier attempt was updated in place) |
| Local | `wrangler dev` and the tests read `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.env` (connector role on `step-06-dev`) |

```bash
npm run migrate          # owner, step-06-dev (from .env)
npm test                 # all tests, then the data matrix again in app-layer mode
npm run dev / npm run deploy
```

**What pooling changes:** before, every request opened its own connection to Neon (TCP, TLS and login, several round trips across the world). Hyperdrive keeps warm connections next to the Worker, so a request reuses one: faster, and Neon sees a few pooled connections instead of one per request. The code still opens and closes a `pg` Client per request; Hyperdrive makes that cheap.

**Why caching is off (lesson 19.9):** Hyperdrive's cache keys on the SQL text and parameters. With RLS, the company is set separately by `set_config`, which the cache can't see. Two companies running the same query would share one cache entry, and company B could be handed company A's rows.

## Tools

| Tool | What it does |
|---|---|
| `list_orders` | Orders newest first, one line each. Filters `from`/`to`, `customer`, `product`. Keyset cursor pagination (`(order_date, order_id) < cursor`), 1-50 per page |
| `get_sales_summary` | Revenue, orders and units by month, product or customer, plus the overall total, optional date range. Same revenue formula as `answer_business_question` |
| `create_order` | One customer, 1-20 lines. One transaction; copies each product's current `list_price` into `unit_price`; next `SO-n` number under a per-company advisory lock. `readOnlyHint: false, destructiveHint: false, idempotentHint: false`. Rejects unknown names, a future date, duplicate lines, quantity < 1 |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members` | From step 5 |

## Row-level security (`0007_row_level_security.sql`)

- All 5 business tables: `ENABLE` and `FORCE ROW LEVEL SECURITY`, policy `tenant_isolation FOR ALL TO stockroom_app USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (same)`.
- With no company set, `current_setting(..., true)` is NULL, so nothing is visible.
- `forTenant(caller, fn)` in `src/db.ts` is the only way to the database (`withDb` isn't exported): BEGIN, `set_config('app.tenant_id', $1, true)` with the company from the verified token as a parameter, the tool's queries, COMMIT (ROLLBACK on any error). Every tool uses it. Queries still keep `WHERE org_id = $1` as a second wall.

### Gaps closed (lesson 19.10)
- **Same "not found":** a customer or product of another company gets exactly the same message as one that doesn't exist (tested).
- **No back doors:** a test checks that the connector can't execute any SECURITY DEFINER function, read a view that isn't `security_invoker`, or read a materialized view.
- **TRUNCATE:** revoked from `stockroom_app`, `neondb_owner` and PUBLIC (RLS doesn't apply to TRUNCATE).
- **Logs:** `logDbError` logs only the error code, table, constraint and message, never Postgres' `detail` (which contains row values). The model only ever gets a short, generic message.

## Data matrix (`test/data-matrix.test.ts`, lesson 19.12)

Two companies, Alpha and Bravo, each with one clearly named row in every table. Acting as Alpha it calls every tool (all 10 business questions, all 4 comparisons, list/summary/create) and touches every table as the connector role: nothing of Bravo may appear, Alpha's data must be complete, no company set means no rows, Bravo's rows can't be updated, deleted or written into.

It runs twice:
1. **Normal:** the Worker's Hyperdrive is the connector role, so RLS is on (48 tests).
2. **App layer** (`vitest run --mode app-layer`): the Worker gets the owner role, which bypasses RLS, so only our own `WHERE org_id = $1` keeps companies apart (23 tool tests; the database tests skip).

### Planted bugs (each added, run, then removed)

| Bug | Normal run | App-layer run |
|---|---|---|
| 1. `best_customers` with no company filter (`WHERE $1::text IS NOT NULL`) | passed: RLS hid the leak | **caught**: Alpha saw "Bravo Customer" and 10 rows |
| 2. `categories` policy with `WITH CHECK (true)` | **caught**: Alpha could insert a category for Bravo and move a row into Bravo | (database layer, skipped) |
| 3. `list_orders` run outside `forTenant` | **caught**: no company set, so Alpha saw 0 orders | passed: the WHERE clause still filtered |

Each layer catches what the other misses, which is why both stay.

## Tests

`test/step06.test.ts` (21): auth, security and roles from step 4, the step 5 tools, pagination with no repeats or gaps, filters, summaries, recoverable errors, `create_order` (price copy, nothing saved on a bad name, future date, duplicates, two orders at once get different numbers), cross-tenant checks. Tests set up and clean their own data with the owner role.
