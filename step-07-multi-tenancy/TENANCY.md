# Tenancy decision record

Stockroom serves many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment must serve them all, and no company may ever see another's data. This record compares the ways to keep their data apart, says what this server does and why, and lists the tests that prove it.

## The three isolation models

| | **Shared tables + row-level security** (pool) | **Schema per company** (bridge) | **Database (or Neon project) per company** (silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row carries `org_id`; Postgres policies hide other companies' rows inside each transaction. One wrong policy or a role with `BYPASSRLS` can leak, so it needs tests and a second filter in every query | Logical, by `search_path`. A query that names another schema, or a pooled connection left on the wrong `search_path`, leaks | Physical. Another company's rows aren't in the database at all; a bug in one query can only show the caller's own rows |
| **Cost** | Lowest: one database and one compute for everyone; Neon scales it to zero when idle | Low to medium: one database, but the catalogue grows with every company | Highest: a database (and with a project, a compute) per company. Fine for a few paying customers, too much for hundreds of small ones |
| **Migrations** | Run once | Run once per schema; a failure halfway leaves companies on different versions | Run once per database, by script, or the databases drift |
| **Noisy neighbours** | Everyone shares one compute: one company's big import slows the rest. Needs per-company limits | Same as pool | None between companies: each has its own compute (a Neon project), or at least its own database |
| **Backups and restore** | One backup. Restoring one company means picking its rows out of a point-in-time copy | One backup; a schema can be dumped on its own | Per company: restore or branch one company without touching anyone else |
| **Compliance** | Hard to promise "your data is in its own database", or a region per company | Slightly easier to export or delete one company | Easy to promise: own database, own region, own retention, deleted by dropping it |
| **Where it breaks** | Hundreds of thousands of companies are fine; a company that needs its own region or contract is not | Thousands of schemas slow the catalogue and every migration | Hundreds of small companies: cost and migration time |

Sources: the [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy), PostgreSQL's [row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) and [schemas](https://www.postgresql.org/docs/current/ddl-schemas.html) pages, and book lesson [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/).

## Decision

**Shared tables with row-level security for most companies, and a dedicated Neon database for an enterprise tier.**

- **Shared tier (the default).** Every new company lands here. It is cheap, it scales to many small distributors, and step 6 already made it safe: forced RLS on every business table, a connector role without `BYPASSRLS`, the company set per transaction, and an `org_id` filter in every query as well.
- **Dedicated tier (enterprise).** A company that pays for it, or must have it for compliance (Stockroom's large retailer), gets its own Neon database behind its own Hyperdrive config. The same migrations, connector role and policies run there too, so a wrong row in the tenant table still can't show one company another's rows.
- **No schema-per-company.** It gives little more isolation than the shared tier, and per-schema migrations are a step towards the silo's cost without its guarantees.

Production setup of the dedicated tier: a separate Neon project (`stockroom-enterprise`), which gives the company its own compute (no noisy neighbours), its own backups and point-in-time restore, and a region of its own if it needs one. On Neon's free plan a second database on the `step-07` branch works the same way for the code, at the price of sharing the shared tier's compute and backups; the router can't tell the difference.

## How the server applies it

| Place | How it gets the tenant |
| --- | --- |
| **`/mcp` guard** (`src/mcp-auth.ts`) | Verifies the token, then ONE query against the sign-in database (`currentMembership` in `src/tenant.ts`) reads the user's current role and the company's tier. Builds `{ orgId, userId, role, tier, database, requestId }` once per request. A removed member gets 403, a dedicated company whose binding is malformed gets 503 |
| **Every tool, resource and prompt handler** | `tenantFrom(ctx)`. No tool takes a company or user ID (a test checks every input schema). The server has no resources or prompts in this step; a guessed URI or prompt name gets JSON-RPC "Method not found" |
| **Business data** (`src/db.ts`) | `forTenant(ctx, work)` is the only way to the database. The tenant router (`connectionStringFor`) picks `HYPERDRIVE` for shared companies or the company's `TENANT_DB_<NAME>` binding. A missing binding throws `TenantDatabaseMissing`: it never falls back to the shared database. Inside: `SET LOCAL ROLE stockroom_app`, the company set with `set_config(..., true)`, READ ONLY unless the tool writes |
| **Tenant registry** | The `tenant` table (`migrations/0003_tenants.sql`) in the sign-in database: `org_id`, `tier`, `database_binding`. It is there because the router must know where to go before it opens a database, and the guard already reads the membership row in that database on every call. No row means shared. Only an operator changes it (`npm run tenant:tier`); no tool writes it |
| **Company settings** (`src/settings.ts`) | The `company_settings` table (`db/migrations/0008`), under the same forced RLS, in each company's own database; cached in Workers KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, deleted after every update |
| **KV, Durable Objects, background work** (later steps) | `tenantKey(ctx, ...)`, `tenantObjectName(ctx)` and `TenantEnvelope` (`{ orgId, userId, requestId }`, no role). Every part of a key is percent-encoded, so a part with a colon can't reach into another company's prefix. A handler that receives an envelope re-checks `currentMembership` before acting |
| **Logs** | `logToolFailure` writes the company and request ID first, then the tool, error class and Postgres code. Never the message or any row |
| **Migrations** | `npm run db:migrate -- --all` (add `--target=prod`) applies the same files, in order, to the shared database and every dedicated one listed in `.env.owner`, and stops at the first failure |

## A company's life

- **Created:** on a person's first sign-in, a personal company with them as admin (step 4), on the shared tier.
- **Moved to its own database:** `npm run tenant:tier -- <company-id> dedicated ENTERPRISE --remote`, best at sign-up before it has data. The script doesn't copy rows; a company with data needs them copied first.
- **Invite:** `invite_member` (admins) returns a link to `/accept-invitation`. The invitee signs in with the invited email and the organization plugin's own accept endpoint adds them.
- **Work in another company:** `list_my_companies` lists them; to switch, the user connects again and picks one on the select-company page. No tool changes the company a token speaks for.
- **Remove:** `remove_member` (admins) deletes the membership and cancels open invitations. The next call with that person's token gets 403, because the guard reads membership on every request. You can't remove yourself or the last admin.
- **Close a company:** not a tool. An operator deletes the organization in the sign-in database (its members, invitations and tenant row go with it) and, for a dedicated company, drops its database and Hyperdrive config; for a shared one, deletes its rows inside its own company setting.

### Invitations: the email limit

This server sends no email, so it can't verify anyone's address, and anyone could sign up as `ali@retailer.com`. The organization plugin is set to `requireEmailVerificationOnInvitation: true`, so an invitation can be accepted only by a signed-in user **whose email is verified and matches the invitation**. Until email sending is added, that means an operator marks an invitee's address verified by hand, after checking it out of band (for example, a call to the person):

```
npx wrangler d1 execute AUTH_DB --remote --command "UPDATE \"user\" SET \"emailVerified\" = 1 WHERE \"email\" = 'ali@retailer.com'"
```

Without that step, nobody can accept an invitation: safe, but manual. The tests check both halves: an unverified invitee is refused, and a verified user with someone else's link is refused.

### Single sign-on (optional, not built)

Step 7's optional SSO is not built here. With Better Auth's `@better-auth/sso` plugin, the retailer's OIDC provider would be registered with `organizationId` set to the retailer's organization, so anyone who signs in through it is added to that company as a member. It differs from step 4's sign-in, where a person signs up with email and password and lands in a personal company. Someone in two companies (their own and the retailer's) still picks one when they connect, as now.

## Proof: the cross-tenant suite

`test/tenancy/` runs with `npm test`, against two local Postgres databases (PGlite): the shared one and a dedicated `TENANT_DB_ENTERPRISE`, both migrated with `migrate.ts --all`. Three companies:

- **Alice** (shared)
- **Carol** (shared, same database as Alice)
- **Bob** (dedicated, his own database)

Each has the sample data plus one private customer and order, so any leak shows as a name in someone else's reply.

| Attempt | Result |
| --- | --- |
| Every read tool as Alice, then as Bob | Each sees only their own data, and none of the other two companies' names. Bob's data is read from his own database |
| `create_order` as Alice and as Bob | Alice's order is only in the shared database, Bob's only in the enterprise database (counted directly in each) |
| Guessed order number (another company's private order) with `get_order` | "Not found", worded exactly like a number that exists nowhere, so it can't confirm another company's order exists |
| `SO-0001`, which every company has | Each company gets its own SO-0001 |
| Guessed resource URIs (`stockroom://orders/…`, `notes://<orgId>/1`) and a prompt name | JSON-RPC "Method not found"; nothing returned |
| Alice changes her currency | Carol (same database) and Bob (own database) still see PKR |
| Every KV key the server wrote | Starts with `org:<that company>:` |
| A value planted under Bob's KV key | Never read by Carol |
| A SELECT with no WHERE clause, as Alice's company, on the shared database | Only Alice's rows (RLS); and on Bob's database, nothing at all |
| A tool argument naming another company (`org_id`, `orgId`, `company`, `user_id`) | Ignored: Alice still gets only her own orders |
| Picking Bob's company on the select-company page | Refused by Better Auth; connecting again still gives Alice's company |
| A still-valid token after the user left the company | 403 on the next call |
| A dedicated company whose database binding is missing | An error; nothing read from or written to the shared database instead |
| A member calling each admin tool | "Forbidden (403)" |
| A demoted admin, same token | Refused admin tools on the next call |
| A removed member, same token | 403 on the next call, and can't pick the company when connecting again |
| An invitation accepted unverified, or by someone else | Refused |
| One person in two companies | Reconnects and picks each in turn; each connection sees only that company |

Results: **152 tests pass** (`npm test`, 13 files), including the 38 in `test/tenancy/`, and step 6's data matrix and query check. The data matrix's configuration checks now cover `company_settings` too.

### Planted bugs

A suite that has never failed proves little (book lesson 19.12). I planted each bug, ran `npx vitest run test/tenancy`, and removed it:

| Planted bug | Caught? | Tests that failed |
| --- | --- | --- |
| The router falls back to the shared database when a dedicated binding is missing | **Caught** (2) | "gets an error, and nothing is read from or written to the shared database instead"; "refuses, and never falls back to the shared database" |
| Settings cached under the key `settings`, without the company | **Caught** (4) | "one company's settings change never shows in another's"; "every KV key the server wrote starts with its own company"; "a value planted under another company's key is never read"; "starts every key with the company" |
| The guard skips the membership check and trusts the token | **Caught** (2) | "a token for a company the user has since left stops working on the next call"; "a removed member loses access on their very next call" |

The bug of a query with its `WHERE org_id = $1` removed is caught by step 6's query check (`test/query-check.test.ts`, which runs the tools with RLS off). With RLS on, the cross-tenant suite shows that RLS alone still holds such a query to the caller's company.
