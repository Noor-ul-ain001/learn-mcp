Live MCP URL: https://learn-mcp-step-07.learn-mcp-step-06.workers.dev/mcp

> **Redeployed on 2026-12-10 to a second Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-07.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to a second free account, with its own D1 sign-in database, settings KV namespace and Hyperdrive configs on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-07`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-07` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-07-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 07 notes: multi-tenant MCP server

The step 6 sales server, made multi-tenant by design. The decision record, the isolation-model comparison and the test results are in [TENANCY.md](TENANCY.md).

- **Two tiers.** Shared tables with row-level security for most companies; a dedicated Neon database (`stockroom_enterprise`, behind the `TENANT_DB_ENTERPRISE` Hyperdrive config) for the enterprise tier.
- **One tenant context per request** (`src/tenant.ts`): `{ orgId, userId, role, tier, database, requestId }`, built once by the `/mcp` guard from the token plus one membership query, read by every handler with `tenantFrom(ctx)`.
- **A tenant router** (`connectionStringFor` in `src/db.ts`): shared companies go to `HYPERDRIVE`, a dedicated company to its own binding, and a missing binding is an error, never a fallback to the shared database.
- **Helpers for later steps:** `tenantKey()`, `tenantObjectName()` and the `TenantEnvelope` type.
- **New tools:**
  - `get_order`, `list_my_companies` and `get_company_settings` (any member)
  - `update_company_settings`, `invite_member` and `remove_member` (admins only)
- **An `/accept-invitation` page** where an invitee joins, signed in with the invited, verified email.

## Tools

| Tool | Who | Annotations |
| --- | --- | --- |
| `list_orders`, `get_order`, `get_sales_summary`, `answer_business_question`, `describe_schema`, `compare_designs` | any member | read-only |
| `create_order` | any member | not idempotent |
| `list_my_companies`, `get_company_settings` | any member | read-only |
| `update_company_settings` | admin | idempotent |
| `list_company_members` | admin | read-only |
| `invite_member` | admin | idempotent (renews an open invitation) |
| `remove_member` | admin | **destructive**, idempotent |

No tool takes a company or user ID (`tool-contract.test.ts` checks every input schema).

## Setup (how to rebuild this step)

1. **Sign-in database:** D1 `learn-mcp-step-07-auth`. `npx wrangler d1 migrations apply AUTH_DB --remote` applies 0001 to 0003; 0003 adds the `tenant` table. The account was at the free plan's 10 D1 databases, so I deleted `learn-mcp-auth-staging`, a leftover from my first run.
2. **Settings cache:** KV namespace `learn-mcp-step-07-settings`, bound as `TENANT_CACHE`.
3. **Neon, shared tier:** branch `step-07` from `step-06`, in project `step5`; its owner string goes in the git-ignored `.env.owner` as `PROD_DATABASE_URL`.
   - The project was at the free plan's 10 branches. I deleted the old `step-10` branch from my first run, and renamed my first run's `step-07` to `step-07-old-2026-11-28`.
   - The step-10 deletion left two Hyperdrive configs (`learn-mcp-step-10` and `learn-mcp-step-10-tenant-db-enterprise`) pointing at nothing. Cloudflare's 10-config limit was full too, so I deleted those two.
4. **Neon, dedicated tier:** database `stockroom_enterprise` on the same branch (`CREATE DATABASE`); its owner string is `PROD_TENANT_ENTERPRISE_DATABASE_URL`.
   - From my computer, the direct host kept resetting the TLS handshake, so both owner strings use the `-pooler` host. Even then only about one connection in six got through, so retry a script if it fails.
   - The Worker isn't affected: Hyperdrive reaches the direct host from Cloudflare.
5. **Migrations on both databases:** `npm run db:migrate -- --all --target=prod`.
6. **Hyperdrive configs:** `npm run db:connector -- --all --target=prod` creates `learn-mcp-step-07` and `learn-mcp-step-07-tenant-enterprise`, both with caching off. Their ids go in `wrangler.jsonc`.
   - Run it with `--all`: both databases share one server, so they share one `stockroom_app` role and password. A separate run for the second database would reset the password under the first one's config.
7. **Deploy:** `npm run deploy`, then `npx wrangler secret put BETTER_AUTH_SECRET` (a fresh production secret, not the `.dev.vars` one).
8. **Sample data:** connect, sign in, then `npm run db:seed -- <company-id> --target=prod`. For the enterprise company:
   - `npm run tenant:tier -- <company-id> dedicated ENTERPRISE --remote`
   - `npm run db:seed -- <company-id> --target=prod --tenant=enterprise`

**Live check (done 2026-12-09, with throwaway accounts since deleted).** I made one shared company and one dedicated company through the real OAuth flow and seeded each into its own database. Through the deployed server:

- Each listed its own orders and created an order.
- Each read back its own `SO-0306` (totals 1120 and 3920).
- An `org_id` argument naming the other company was ignored.

The dedicated company's data existed only in `stockroom_enterprise`, so it could only have been read through `TENANT_DB_ENTERPRISE`.

Tests: `npm test` (152 tests, two local Postgres databases via PGlite, never Neon). `npm run typecheck`.

## How to confirm which database a company's queries reached

- `describe_schema` counts rows in your company: a dedicated company's counts come from its own database.
- In Neon, run `select count(*) from orders where org_id = '<company-id>'` on `neondb` and on `stockroom_enterprise`. A shared company's rows are only in `neondb`, a dedicated company's only in `stockroom_enterprise`.
- Cloudflare dashboard, Hyperdrive: each config's **Metrics** tab shows queries only for the companies routed to it.

## Prompts to try

Use two users in different companies, in Claude (Customize → Connectors) and in ChatGPT (Plugins → custom MCP server).

1. "List my 10 most recent orders." Each user sees only their own company's orders.
2. As a member: "Change our currency to USD." It should be refused (403). As an admin it should succeed. Then: "What are our company settings?"
3. "Show me order T-…" (the other company's private order number). The reply should be "not found".
4. "Which companies do I belong to?" Then disconnect, connect again and pick the other company. Do this on the deployed server, for a user in two companies.
5. As an admin: "Invite ali@example.com as a member." Then, after Ali has joined: "Remove ali@example.com." Ali's next call should be refused.

## Screenshots

Claude screenshots retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 28 Nov 2026.

In Claude the step 7 connector is listed under the name "Learn-mcp-step-06 MCP", because the workers.dev subdomain of the redeploy account is `learn-mcp-step-06`; the URL is `learn-mcp-step-07`.

- `claude.png`: my company (NOOR UL AIN's company), my role (admin), the company settings (PKR, financial year from July, large-order limit 100,000) and 2026 sales (279 orders, PKR 1,798,680).
- `claude-cross-company-refused.png`: asking to switch to "sara's company" and see its orders is refused: I'm not a member, no tool switches company, and every query is limited to the company in my sign-in.
- `claude-create-order.png`: creating order SO-0306 for Multan Traders (PKR 23,750) in my own company.
- `chatgpt.png`: ChatGPT (signed in as Sara, admin of "sara's company", on 28 Nov) listing the one company Sara belongs to, its settings, and this year's totals.
- `chatgpt-sara-orders-revenue.jpg`: Sara's latest orders and this year's revenue in ChatGPT.
- `chatgpt-sara-cross-company-refused.jpg`: asking ChatGPT, as Sara, for NOOR UL AIN's company's orders is refused.

## Reflection

- What I learned: One server can serve many companies safely if the company always comes from the signed-in user, never from what the user types. Small companies share tables protected by row-level security, and a big company can get its own database, but the tools work the same way for both.
- What was hard and how I got past it: Making sure the tools never knew which kind of database a company used. I put that choice in one tenant module, and the cross-company tests ran for a shared company and a dedicated one, so I could see neither could read the other's data.
- What I will learn next on my own: I will learn how to move a company's data from the shared tables to its own database safely, because my script only sets this up for a new company with no data yet.
