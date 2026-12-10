Live MCP URL: https://learn-mcp-step-06.learn-mcp-step-06.workers.dev/mcp

> **Redeployed on 2026-12-10 to a second Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-06.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to a second free account, with its own D1 sign-in database and Hyperdrive config on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-06`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-06` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-06-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 06 notes: production data tools on Neon

The step 5 sales server, made production-ready:

- **Hyperdrive** in front of Neon. The Worker holds no connection string; it reaches the `step-06` branch through the `HYPERDRIVE` binding, as the connector role, with **query caching off**.
- **Two branches**: `step-06` (production, behind Hyperdrive) and `step-06-dev` (created from it, used by `npm run dev`).
- **Two roles**: `neondb_owner` runs the migrations and seed scripts from my computer; `stockroom_app` (migration 0006) is the only role the Worker uses. It can read and write business rows, but can't change the schema or TRUNCATE, and has **no BYPASSRLS**.
- **Row-level security** forced on every business table (migration 0007), with one `forTenant(ctx, fn)` helper that every tool goes through.
- **Three new tools**: `list_orders`, `get_sales_summary` and `create_order`.

## Tools

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_orders` | Orders newest first, filtered by date range, customer or product, one page at a time (keyset cursor, at most 50 per page) | read-only |
| `get_sales_summary` | Orders, units and revenue grouped by month, product or customer, with totals for the whole range | read-only |
| `create_order` | One order and its lines in **one transaction**, each line priced at today's `list_price`, with the next `SO-` number | not read-only, not destructive, **not idempotent** |
| `answer_business_question`, `describe_schema`, `compare_designs` | From step 5, now through `forTenant` | read-only |
| `list_company_members` | From step 4 (D1), admins only | read-only |

Design choices:

- **Keyset pagination, not OFFSET.** The cursor is the last `(order_date, order_id)` of the page, base64url-encoded. Every page costs the same, and an order created between two calls can't shift rows between pages. The cursor holds no company: the next page is still read inside the caller's own company.
- **Small responses.** `list_orders` returns at most 50 orders; `get_sales_summary` returns at most 36 groups and says "showing 3 of 13" when it cut the list, with totals for the whole range so the model never has to page through orders to add them up.
- **`get_sales_summary` reuses** the order-lines join (`LINES`) from `answer_business_question`, so both tools add up revenue the same way (a test checks their totals match).
- **`create_order` validation.** The input schema refuses no lines, more than 20 lines, a quantity that isn't a whole number from 1 to 10,000, a badly formatted date, and any extra field (each line is a strict object, so a `unit_price` from the model is refused, not silently dropped). The handler refuses a future date and the same product twice. Unknown customers and products get an error that says what to do next (for products it lists the real ones). Any error rolls the whole transaction back, so nothing is half-saved (tested).
- **The price comes from SQL.** `unit_price` is copied from `products.list_price` inside the INSERT, so the model can't choose a price.
- **Order numbers.** The next `SO-NNNN` is read under a per-company `pg_advisory_xact_lock`, so two calls at the same moment can't pick the same number.

## Hyperdrive and pooling

A Worker can't keep a database connection between requests, so without Hyperdrive every tool call would open a new TCP + TLS + Postgres connection to Neon in the US, several round trips before the first query. Hyperdrive keeps a pool of warm connections next to the database and gives each request one of them, so opening a connection from the Worker is cheap and Neon sees a small, steady number of connections however many requests come in.

What pooling changes: a pooled connection is shared by many requests one after another, so **nothing may be left on the connection between requests**. That is why the company is set with `set_config('app.tenant_id', $1, true)`: the `true` makes it local to the transaction, so it ends at COMMIT or ROLLBACK and the next request that gets this connection starts with no company and sees nothing until it sets its own. `SET LOCAL ROLE` works the same way.

**Query caching is off** (`--caching-disabled`). Hyperdrive's cache keys on the query text and parameters, but the company is not in the query: it is in `app.tenant_id`, set by an earlier statement in the transaction. Two companies running the same `list_orders` query with the same filters send exactly the same text, so a cache could hand company B the rows it cached for company A (book lesson 19.9).

The config is `learn-mcp-step-06` (id `2a0f46743d864a4ea3d66f4c8d133c7d`). `npx wrangler hyperdrive get <id>` shows `"user": "stockroom_app"`, the `step-06` branch's host and `"caching": { "disabled": true }`.

How to confirm requests go through Hyperdrive:

1. `npm run deploy` lists `env.HYPERDRIVE (2a0f…) Hyperdrive Config` as a binding, and the Worker has no other way to reach Neon (no connection string anywhere in its config or secrets).
2. After a tool call, the Hyperdrive config's **Metrics** tab in the Cloudflare dashboard (Storage & Databases → Hyperdrive → learn-mcp-step-06) shows the queries, all uncached.
3. In Neon, `select usename, client_addr, state from pg_stat_activity where usename = 'stockroom_app'` on the `step-06` branch shows the connections Hyperdrive keeps in its pool, from Cloudflare addresses, as the connector role.

## Row-level security

Migration `0007_row_level_security.sql`, on all five business tables:

- `ENABLE` and `FORCE ROW LEVEL SECURITY`. FORCE applies the policies to the table owner too, so the seed script (`db/seed-steps.ts`) now sets the company itself: it copies the demo rows into temporary tables as `org_demo`, then switches the company and inserts.
- One policy, `tenant_isolation`, **for every role** (no `TO` clause), with `USING (org_id = current_setting('app.tenant_id', true))` and the **same** `WITH CHECK`. With no company set, `current_setting(..., true)` is NULL, `org_id = NULL` is never true, and a query sees nothing and can write nothing.
- `TRUNCATE` revoked from the owner too (the connector never had it), because row-level security doesn't apply to TRUNCATE.

On Neon, `neondb_owner` has **BYPASSRLS** (checked: `rolbypassrls = true`), so FORCE doesn't bind the owner there, only roles without it. That is one more reason the Worker must never use the owner's credentials, and why `forTenant()` runs `SET LOCAL ROLE stockroom_app` as a second lock. The seed script sets the company anyway, so it is correct either way.

`forTenant(ctx, fn)` in `src/db.ts` is the only way tools reach the database. It takes the caller from the verified token (never from tool input), opens a transaction (READ ONLY unless the tool asks to write), runs `SET LOCAL ROLE stockroom_app`, sets a 5-second statement limit, sets the company as a parameter, runs the tool's queries and commits.

The gaps from lesson 19.10, and where each is closed:

| Gap | How it's closed | Test |
| --- | --- | --- |
| "Not found" reveals another company's row | Every lookup runs inside the caller's company, so another company's customer is "not found" with the same words as one that doesn't exist | `data-matrix.test.ts`: create_order for Bob's customer and for a made-up one give the same error |
| SECURITY DEFINER function, definer-rights view, materialized view | None exists that the connector can use; it has no CREATE on any schema, so it can't make one | `data-matrix.test.ts`: catalog check |
| TRUNCATE skips the policies | No role has TRUNCATE on a business table | `data-matrix.test.ts`: ACL check |
| Rows in logs and errors | `logToolFailure` logs only the tool, the error class and the Postgres error code and constraint name, never the message (which can contain values); tool errors never include database messages | code review |
| A role with BYPASSRLS | `stockroom_app` is created in SQL with `NOBYPASSRLS` | `connector-role.test.ts` reads `rolbypassrls` |

## Which check catches which bug

There are two checks:

- **The data matrix** (`test/data-matrix.test.ts`, lesson 19.12). It acts as Alice's company, with Bob's company in the same tables, as the connector role with row-level security on. For every **table** it checks that Alice sees her own rows and none of Bob's, can't insert, update or delete a row of Bob's, and that with no company set she sees nothing and writes nothing. For every **tool** it checks that nothing of Bob's appears and that Alice sees her **own** data. It also checks the configuration: every table with `org_id` has RLS forced, every policy is for all roles with the same USING and WITH CHECK, and there's no TRUNCATE.
- **The query check** (`test/query-check.test.ts`). It runs the same tool checks with row-level security **switched off** on the test database, as a role that bypasses it would. Only the tools' own `org_id = $1` filters stand between the companies.

I planted each bug, ran the checks, and removed it:

| Planted bug | Data matrix | Query check | Why |
| --- | --- | --- | --- |
| 1. A policy on `orders` with `WITH CHECK (true)` | **Caught**: 3 tests failed: "inserts a row for Bob: expected { rows: 1 } to deeply equal { refused: '42501' }", the same with no company set, and the policy check | not needed | USING still hides Bob's rows, so reads look fine, but the insert cell shows Alice can write rows into Bob's company |
| 2. `list_orders` querying outside `forTenant` (no company set) | **Caught**: "expected +0 to be 50" (Alice saw none of her own orders), and the order she had just created was missing from `list_orders` | not needed | With no company set the policies match nothing, so the tool fails closed: empty, not leaking. The matrix's "sees her own data" half catches it |
| 3. `list_orders` with no `org_id` in its WHERE clause | **Not caught**: all 18 tests passed | **Caught**: `list_orders {"limit":50} leaked "Bob Secret"` | Row-level security still hid Bob's rows, so the tool looked correct. With the policies off, the missing filter showed Bob's newest order to Alice |

So the two layers need two checks: the matrix proves the **database** keeps companies apart, and the query check proves **each query** does too, so one mistake in either layer is not enough to leak.

## Setup (how to rebuild this step)

1. In Neon (project `step5`), create the branch `step-06` from `step-05`, and `step-06-dev` from `step-06`. Put each branch's **owner** connection string in the git-ignored `.env.owner` (`DATABASE_URL` for dev, `PROD_DATABASE_URL` for production, see `.dev.vars.example`).
   - The free plan allows 10 branches per project and 10 Hyperdrive configs per Cloudflare account, and I had hit both. To make room I deleted two old dev branches (`step-09-dev`, `step-10-dev`) and one old Hyperdrive config (`learn-mcp-step-08-tenant-db-enterprise`) from my first run of this bootcamp, and renamed my abandoned 28 Nov `step-06` branch to `step-06-old-2026-11-28` (it can't be deleted while `step-07` is branched from it).
2. `npm run db:migrate` and `npm run db:migrate -- --target=prod` apply migrations 0006 (connector role) and 0007 (row-level security). The first try of 0006 failed on Neon with "permission denied to alter role": the owner isn't a superuser, and Postgres won't let a non-superuser name the `NOSUPERUSER` attribute at all. I removed it (a role made by a non-superuser can never be one, and the test checks `rolsuper` is false).
3. `npm run db:connector` gives `stockroom_app` a password and writes its dev-branch string to the git-ignored `.env` for `npm run dev`. `npm run db:connector -- --target=prod` creates the Hyperdrive config `learn-mcp-step-06` with caching off and prints its id, which goes in `wrangler.jsonc`.
4. `npm run deploy`, connect in Claude or ChatGPT and sign in, then copy the sample data into your company: `npm run db:seed -- <company-id> --target=prod`. The company id is in D1: `npx wrangler d1 execute AUTH_DB --remote --command "select id, name from organization"`.

Tests: `npm test` (113 tests, a local Postgres via PGlite, never Neon). `npm run typecheck`.

## Prompts to try

In Claude (Customize → Connectors → add the URL above) and ChatGPT (Plugins → add custom MCP server, OAuth):

1. "List my 10 most recent orders." Then: "Show me the next page."
2. "Which orders did Karachi Foods place in March 2026?"
3. "Show sales by month for 2026 as a chart." / "Who are my top 5 customers this year?"
4. "Create an order for Karachi Foods: 3 Cooking Oil 1L and 1 Basmati Rice 5kg." Then: "Show my latest order."
5. "Create an order for Karachi Foods for 2 Golden Teapots." (It should refuse and list the real products.)

## Screenshots

Claude screenshots retaken on 10 Dec 2026 from the redeployed server; the `chatgpt*` files are from 28 Nov 2026.

- `claude.png`: the 5 most recent orders, the first page of `list_orders`, with a cursor for the next page.
- `claude-next-page.png`: the next 5 orders, fetched with that cursor, with no order skipped or repeated.
- `claude-create-order.png`: `create_order` for Lahore Mart (6 x Basmati Rice 5kg, 4 x Cooking Oil 1L): order SO-0306, total 16,940.
- `claude-sales-summary.png`: 2026 sales by month (280 orders, 1,815,620 including the new order), with the best month.
- `chatgpt.png`, `chatgpt-next-page.jpg`, `chatgpt-create-order.jpg`, `chatgpt-sales-summary-chart.png`: the same flows in ChatGPT.

The taskbar and chat times were cropped or covered in the ChatGPT screenshots before committing.

## Reflection

- What I learned: A server for real companies needs more than working queries. Long lists come one page at a time, a new order is saved in one transaction, and row-level security in the database keeps each company's rows apart, even if a tool forgets to filter by company.
- What was hard and how I got past it: Two safety layers looked like one. When I removed the company filter from one query, the row-level security still hid the other company's rows, so the main test passed. I added a second test with row-level security switched off, and that one caught the mistake.
- What I will learn next on my own: I will learn how to read a Postgres query plan, so I can see why a query is slow and whether it uses an index.
