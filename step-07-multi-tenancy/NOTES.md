# Step 07 Notes: Multi-tenant MCP server

**Live MCP URL:** https://learn-mcp-step-07.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Neon branches (project `step5`) | `step-06` → `step-07` (production, Hyperdrive points here) → `step-07-dev` (local dev and tests) |
| Hyperdrive `learn-mcp-step-07` | In front of `step-07` as `stockroom_app`, query caching off. Bound as `HYPERDRIVE` |
| Row-level security | Migration `0007` applied to `step-07` and `step-07-dev` (and, late, to `step-06`, where it had been missed) |
| Auth | Shares the step 4 D1, so the Worker uses the same `BETTER_AUTH_SECRET` |

## Live test companies

| Account | Company | Tier | Data |
|---|---|---|---|
| NOOR UL AIN | NOOR UL AIN's company | shared | `neondb` on branch `step-07` |
| sara | sara's company | enterprise (`TENANT_DB_ENTERPRISE`) | `stockroom_enterprise` on branch `step-07`, seeded with 305 demo orders. 0 rows in the shared database |

Screenshots so far: **sara (enterprise)**, all `claude-sara-*`: companies and settings, orders and revenue (280 orders, PKR 1,802,580 = sara's enterprise data), creating an order, and a request for NOOR's company refused. **Pending:** NOOR (shared) screenshots (reconnect step-07 as NOOR; NOOR's 2026 total is 280 orders, PKR 1,800,240). ChatGPT (sara): `chatgpt-sara-*` (companies and settings, 280 orders and PKR 1,802,580, NOOR's company refused). Note: the name at the bottom left of Claude is the Claude account, not who is signed in to the connector.

Note: the `step-07` branch now has two databases, so `neonctl connection-string` needs `--database-name neondb` or `--database-name stockroom_enterprise`.

## Progress

- [x] 1. Copied step 6, new Neon branches, Hyperdrive, deployed (code is still step 6's: 69 + 23 tests pass)
- [x] 2. `TENANCY.md`: isolation models compared, decision, every place company data is touched
- [x] 3. Tenant module `src/tenant.ts`: `resolveTenant` gives `{ orgId, userId, role, tier, requestId }` once per request (company from the token, membership, role and tier re-read from D1 every call), plus `tenantKey`, `tenantObjectName`, `TenantEnvelope`, `envelopeOf`, `recheckEnvelope`. Tier lives in a new D1 table `tenant` (`migrations/0003_tenants.sql`, no row = shared). DB error logs now carry `orgId` and `requestId`. Tests in `test/tenant.test.ts` (81 + 23 pass). **Not deployed yet:** apply `0003` to the remote D1 first
- [x] 4. Tenant router (`connectionStringFor` in `src/db.ts`): shared → `HYPERDRIVE`, enterprise → its own `TENANT_DB_*` binding from the D1 `tenant` row. A missing or wrong binding fails, never falls back to the shared tables. Enterprise database `stockroom_enterprise` on `step-07` and `step-07-dev`, same migrations and RLS, behind Hyperdrive `learn-mcp-step-07-tenant-db-enterprise` (caching off). `npm run migrate:all` migrates every `*_OWNER_DATABASE_URL`. Tests in `test/router.test.ts` (86 + 23 pass; the app-layer `describe_schema` check failed once and passed on three re-runs, watch it). **Not deployed yet**
- [x] 5. Company tools (`src/company.ts`): `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` and `remove_member` (admin). Settings in Neon table `company_settings` (`db/migrations/0008`, RLS forced, in every tenant database), cached in KV `CACHE` under `org:<orgId>:settings` (5 min), cache deleted on update. Invitations go in Better Auth's `invitation` table and are accepted on the invitee's next sign-in or sign-up. Users with more than one company pick one on `/choose-company` when they connect (postLogin); reconnect to switch. Last admin can't be removed. Tests in `test/company.test.ts` (96 + 23 pass; test timeout raised to 60 s because 5 files now hit Neon at once). **Not deployed yet:** run `0008` on the `step-07` databases first
- [ ] 6. Optional: per-company SSO. **Skipped** (needs a real OIDC provider: Okta, Google or Microsoft)
- [x] 7. Cross-tenant suite `tests/tenancy/cross-tenant.test.ts`: Alpha (shared) and Bravo (enterprise), both directions, every tool with the other's ids, names, guessed cursor and URIs, KV keys, no-`WHERE` query under RLS in both databases, choosing a foreign company, removal, forged token. 18 of 18 pass; results in `TENANCY.md`
- [x] 8. Deployed (version `8f09c1cc`). Tested in Claude as sara (enterprise): companies and settings, orders and revenue, creating an order, and a request for NOOR's company refused (`claude-sara-*`). NOOR (shared) and ChatGPT screenshots skipped for now

## Which database did a company's queries reach?

1. Its tier, from D1 (no row = shared):
   ```bash
   npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "SELECT orgId, tier, databaseBinding FROM tenant"
   ```
2. Its rows, counted in each database (owner role, branch `step-07`). A company's orders exist in exactly one of them:
   ```bash
   npx neonctl connection-string step-07 --project-id <project> --role-name neondb_owner --database-name neondb               # shared
   npx neonctl connection-string step-07 --project-id <project> --role-name neondb_owner --database-name stockroom_enterprise # enterprise
   # then: SELECT org_id, count(*) FROM orders GROUP BY 1;
   ```
   Checked on 2026-11-28: sara's company has 280 orders in 2026 (PKR 1,802,580) in `stockroom_enterprise` and none in `neondb`; NOOR's company has 280 (PKR 1,800,240) in `neondb`.
3. Errors in `wrangler tail` carry `orgId` and `requestId` (never row values).
