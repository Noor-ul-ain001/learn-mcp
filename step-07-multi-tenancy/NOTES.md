# Step 07 Notes: Multi tenant MCP server

**Live MCP URL:** https://learn-mcp-step-07.awaismudasir10.workers.dev/mcp

## How I set it up

| Piece | What it is |
|---|---|
| Neon branches (project `step5`) | `step-06` → `step-07` (production, where Hyperdrive points) → `step-07-dev` (local development and tests) |
| Hyperdrive `learn-mcp-step-07` | Sits in front of `step-07` as `stockroom_app`, with query caching off, bound as `HYPERDRIVE` |
| Row level security | I applied migration `0007` to `step-07` and `step-07-dev`, and later to `step-06` too, where I had missed it |
| Auth | Shares the step 4 D1, so the Worker uses the same `BETTER_AUTH_SECRET` |

## My live test companies

| Account | Company | Tier | Data |
|---|---|---|---|
| NOOR UL AIN | NOOR UL AIN's company | shared | `neondb` on branch `step-07` |
| sara | sara's company | enterprise (`TENANT_DB_ENTERPRISE`) | `stockroom_enterprise` on branch `step-07`, seeded with 305 demo orders, and 0 rows in the shared database |

So far I have screenshots for **sara (enterprise)** in both clients. The `claude-sara-*` files show her companies and settings, her orders and revenue (280 orders and PKR 1,802,580, which is sara's enterprise data), creating an order, and a request for NOOR's company being refused. The `chatgpt-sara-*` files show her companies and settings, the same 280 orders and PKR 1,802,580, and NOOR's company being refused. I still need screenshots as NOOR on the shared tier, by reconnecting step 7 as NOOR, whose 2026 total is 280 orders and PKR 1,800,240. One thing I learned is that the name at the bottom left of Claude is the Claude account, not the person signed in to the connector.

The `step-07` branch now has two databases, so `neonctl connection-string` needs `--database-name neondb` or `--database-name stockroom_enterprise`.

## What I built, in order

1. I copied step 6, made new Neon branches and Hyperdrive, and deployed. At that point the code was still step 6's, and its 69 plus 23 tests passed.
2. I wrote `TENANCY.md`, which compares the isolation models, records my decision, and lists every place company data is touched.
3. I built the tenant module, `src/tenant.ts`. `resolveTenant` gives `{ orgId, userId, role, tier, requestId }` once per request. The company comes from the token, and the membership, role and tier are read again from D1 on every call. The module also has `tenantKey`, `tenantObjectName`, `TenantEnvelope`, `envelopeOf` and `recheckEnvelope`. The tier lives in a new D1 table called `tenant` (`migrations/0003_tenants.sql`), where no row means shared. Database error logs now carry `orgId` and `requestId`. The tests are in `test/tenant.test.ts` (81 plus 23 pass).
4. I built the tenant router, `connectionStringFor` in `src/db.ts`. Shared companies go to `HYPERDRIVE` and enterprise companies go to their own `TENANT_DB_*` binding, taken from their D1 `tenant` row. A missing or wrong binding fails, and it never falls back to the shared tables. The enterprise database, `stockroom_enterprise`, lives on `step-07` and `step-07-dev` with the same migrations and row level security, behind the Hyperdrive config `learn-mcp-step-07-tenant-db-enterprise` with caching off. `npm run migrate:all` migrates every `*_OWNER_DATABASE_URL`. The tests are in `test/router.test.ts` (86 plus 23 pass). The app layer `describe_schema` check failed once and then passed on three runs, so I am keeping an eye on it.
5. I built the company tools in `src/company.ts`: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), and `invite_member` and `remove_member` (admin). Settings live in the Neon table `company_settings` (`db/migrations/0008`, with row level security forced, in every tenant database) and are cached in KV `CACHE` under `org:<orgId>:settings` for 5 minutes, and the cache is deleted on every update. Invitations go into Better Auth's `invitation` table and are accepted on the invitee's next sign in or sign up. Users with more than one company pick one on `/choose-company` when they connect, and reconnect to switch. The last admin cannot be removed. The tests are in `test/company.test.ts` (96 plus 23 pass), and I raised the test timeout to 60 seconds because 5 files now hit Neon at the same time.
6. I skipped the optional per company SSO, because it needs a real OIDC provider such as Okta, Google or Microsoft.
7. I wrote the cross tenant suite, `tests/tenancy/cross-tenant.test.ts`, with Alpha (shared) and Bravo (enterprise). In both directions it tries every tool with the other company's ids, names, a guessed cursor and URIs, plus KV keys, a query with no `WHERE` under row level security in both databases, choosing a foreign company, removal, and a forged token. All 18 tests pass, and the results are in `TENANCY.md`.
8. I deployed (version `8f09c1cc`) and tested in Claude and ChatGPT as sara on the enterprise tier.

## How I check which database a company's queries reached

1. First I look up its tier in D1, where no row means shared:
   ```bash
   npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "SELECT orgId, tier, databaseBinding FROM tenant"
   ```
2. Then I count its rows in each database, using the owner role on branch `step-07`. A company's orders exist in exactly one of them:
   ```bash
   npx neonctl connection-string step-07 --project-id <project> --role-name neondb_owner --database-name neondb               # shared
   npx neonctl connection-string step-07 --project-id <project> --role-name neondb_owner --database-name stockroom_enterprise # enterprise
   # then: SELECT org_id, count(*) FROM orders GROUP BY 1;
   ```
   When I checked on 28 November 2026, sara's company had 280 orders in 2026 (PKR 1,802,580) in `stockroom_enterprise` and none in `neondb`, while NOOR's company had 280 (PKR 1,800,240) in `neondb`.
3. Errors in `wrangler tail` carry `orgId` and `requestId`, and never row values.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
