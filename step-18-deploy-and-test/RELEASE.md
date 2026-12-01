# Release checklist: Stockroom sales server

## Environments

| Environment | Worker | URL | Auth D1 | Neon branch | KV, queues, Workflow |
|---|---|---|---|---|---|
| Development | local `npm run dev` | http://localhost:8787 | local D1 | `step-10-dev` (`.env`) | local |
| Staging | `learn-mcp-step-18-staging` | https://learn-mcp-step-18-staging.awaismudasir10.workers.dev/mcp | `learn-mcp-step-18-auth-staging` | `step-10-dev` | its own KV namespace, `*-step-18-staging` queues, `learn-mcp-step-18-staging-sales-report` |
| Production | `learn-mcp-step-18` | https://learn-mcp-step-18.awaismudasir10.workers.dev/mcp | `learn-mcp-step-04-auth` (shared with steps 4 to 20) | `step-10` | its own KV namespace, `*-step-18` queues, `learn-mcp-step-18-sales-report` |

No data, users, companies, settings or caches are shared between staging and production. Each has its own D1, KV and Neon branch, and each Durable Object namespace belongs to its own Worker. There's no custom domain: both run on workers.dev.

## Before every release

1. [ ] **Version:** bump `version` in `package.json` (semver: patch = fix, minor = new tool or field, major = a tool removed or renamed, or its arguments changed incompatibly).
2. [ ] **Changelog:** add a section to `CHANGELOG.md`. List every change to a tool's name, description, arguments or result, because the model reads them.
3. [ ] **Tests:** `npm run typecheck` and `npm test` pass, including `tests/tenancy` (cross-tenant) against the staging database (`step-10-dev`).
4. [ ] **Migrations:** new files in `db/migrations` are additive, or have a written two-step plan. Apply them to staging (CI does this) and **to production before deploying production**:
   `OWNER_DATABASE_URL=$(npx -y neonctl connection-string step-10 --project-id steep-mud-84349728 --role-name neondb_owner --database-name neondb) node scripts/migrate.ts`, then the same with `--database-name stockroom_enterprise`.
5. [ ] **Staging:** CI deploys it on merge to main, or run `npm run deploy:staging`.
6. [ ] **Evals on staging:** `npm run evals:staging` passes at least 90% (CI blocks the release below that).
7. [ ] **Manual pass:** run the `TEST-PLAN.md` checklist on staging in Claude.
8. [ ] **Approve production** in GitHub Actions (environment `production`), or run `npm run deploy:production`.

## Gradual rollout

For a risky change, deploy a new version without sending all traffic to it, then shift traffic in steps:

```bash
npx wrangler versions upload                                   # new version, 0% traffic
npx wrangler versions deploy <new-version-id>@10% <current-version-id>@90%
# watch for 15 minutes (below), then 50%, then 100%
npx wrangler versions deploy <new-version-id>@100%
```

Durable Objects, queue consumers and the Workflow run on whichever version handles the request, so only split traffic when both versions can read each other's data. Additive migrations make that true.

## What to watch after each release (OBSERVABILITY.md)

- Logs `event = tool_call`: the share of `outcome = error`, compared with before the release, and any new `errorType`.
- Logs `span = db.transaction` with `ok = false` (a missing migration shows up here first).
- Traces of the slowest tool calls: `durationMs` against the previous version.
- Queues: backlog and dead-letter queue counts for `events-step-18` and `order-imports-step-18`.
- Workflows: failed `learn-mcp-step-18-sales-report` instances.
- An OAuth 500 on `/api/auth/oauth2/token` means `BETTER_AUTH_SECRET` doesn't match the shared D1.

## Rollback

1. Find the last good version: `npx wrangler deployments list` (or Workers → learn-mcp-step-18 → Deployments).
2. Roll back the code: `npx wrangler rollback <version-id> -m "reason"` (staging: add `--env staging`). The previous version gets 100% of traffic within seconds.
3. Data: migrations are additive, so the old code keeps working with the new schema. Never run a down-migration in a hurry. If a migration itself was wrong, restore the Neon branch to a point in time (Neon → Branches → Restore), on staging first.
4. Write what happened and why in `CHANGELOG.md`.

## Practice rollback (staging)

Done on staging, so production is never touched:

1. `npm run deploy:staging` twice (versions A and B).
2. `npx wrangler deployments list --env staging` shows B active.
3. `npx wrangler rollback <A> --env staging -m "practice rollback"`.
4. `curl -s -o /dev/null -w "%{http_code}" -X POST https://learn-mcp-step-18-staging.awaismudasir10.workers.dev/mcp` → 401 (the server is up and asks for a token), and `npx wrangler deployments list --env staging` shows A active.
5. Record the version IDs and times in `NOTES.md`.
