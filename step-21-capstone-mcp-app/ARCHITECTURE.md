# ARCHITECTURE.md

The boundaries of this server. Coding agents write most of the code, so these rules, not line-by-line reading, keep its shape. `scripts/check-architecture.sh` enforces each one, and CI runs it on every push (`npm run check:architecture`). Never change a rule and the code it governs in the same change.

| # | Rule | Why |
|---|------|-----|
| 1 | Only `src/db.ts` imports the Postgres driver at run time (`import type` is fine elsewhere). | One place decides how we reach Neon (Hyperdrive), so no tool can open its own path around row-level security. |
| 2 | Only `src/db.ts` opens a connection. | Every connection goes through the tenant router, so shared and dedicated companies are handled the same way. |
| 3 | Only `src/db.ts` sets `app.tenant_id` or opens a transaction (`BEGIN`/`COMMIT`/`ROLLBACK`). Savepoints inside its transaction are allowed. | The company is set once per transaction, through one helper, from the verified token. |
| 4 | No schema outside `src/tenant.ts` and `src/approval-workflow.ts (background job envelope)` declares `orgId`, `userId` or `companyId`. | The company and user come from the verified token, never from tool input. |
| 5 | No connection string or Stripe secret in `src/` or `wrangler.jsonc`. | Secrets live in `wrangler secret` and `.dev.vars` only. |
| 6 | No module-level `let` or `var` in `src/`. Allowed exception: `skills.ts` memoises the digest of the bundled shared skill, which changes only on deploy. | No data is kept in Worker memory between requests (book lesson 17.4); state lives in KV, Durable Objects or Neon. |

## Module map

- `src/index.ts`: routes `/mcp`, OAuth and webhooks, and registers the tools.
- `src/tenant.ts`: resolves company, user, role and tier once per request, and re-checks background envelopes before each write.
- `src/db.ts`: the only database boundary (Hyperdrive, tenant router, `set_config` per transaction).
- `src/auth.ts`: Better Auth on D1 (sign-in data only).
- Every other file holds tools or their logic and reaches data only through `db.ts` helpers.
