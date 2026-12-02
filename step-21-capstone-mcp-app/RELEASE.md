# Release checklist: SupplyLoop

## Environments

| Environment | Worker | URL | Auth D1 | Neon branch | Other resources |
|---|---|---|---|---|---|
| Development | `npm run dev` | http://localhost:8787 | local | `dev` (`.env`) | local |
| Staging | `supplyloop-staging` | https://supplyloop-staging.awaismudasir10.workers.dev/mcp | `supplyloop-auth-staging` | `staging` | KV `supplyloop-cache-staging`, `supplyloop-staging-events` queues, `supplyloop-staging-approvals` Workflow |
| Production | `supplyloop` | https://supplyloop.awaismudasir10.workers.dev/mcp | `supplyloop-auth` | `main` | KV `supplyloop-cache`, `supplyloop-events` queues, `supplyloop-approvals` Workflow |

Nothing is shared between staging and production.

Staging has its own Hyperdrive config, `supplyloop-staging` (caching off, pointing at Neon `staging`). The unused `learn-mcp-step-18-staging-enterprise` config was deleted to stay inside the account's 10-config limit.

## Before every release

1. [ ] **Version:** bump `package.json` (semver). Add a `CHANGELOG.md` entry, listing every change to a tool's name, description, arguments or result.
2. [ ] **Tests:** `npm run typecheck` and `npm test` pass, including `tests/tenancy` (against `dev`).
3. [ ] **Migrations:** they are additive, or have a two-step plan. Apply them to `staging`, then, **before deploying production**, to `main`:
   `OWNER_DATABASE_URL=$(npx -y neonctl connection-string main --project-id solitary-leaf-59517972 --role-name neondb_owner --database-name neondb) node scripts/migrate.ts`
4. [ ] **Staging:** CI deploys it on merge to main, or run `npm run deploy:staging`.
5. [ ] **Evals on staging:** `npm run evals -- --url=https://supplyloop-staging.awaismudasir10.workers.dev/mcp --min-pass-rate=0.9`
6. [ ] **Manual pass:** the NOTES.md demo script on staging, in Claude and ChatGPT.
7. [ ] **Production:** approve the `production` environment in GitHub Actions, or run `npm run deploy:production`.

## Rollback

- **Code:**
  - `npx wrangler deployments list` shows the recent versions.
  - `npx wrangler rollback <version-id>` switches straight back.
  - Durable Objects, the Workflow and the queue consumer move back with it. Additive migrations mean the old code can still read the new schema.
- **Gradual rollout for risky changes:**
  - `npx wrangler versions upload`
  - `npx wrangler versions deploy <new>@10% <old>@90%`
  - Watch the logs for 15 minutes, then move to 50%, then 100%.
- **Data:** Neon has point-in-time restore. Restore `main` to a time before a bad migration into a new branch, check it, then swap the branch. Never run destructive SQL on `main` without a written plan.

## What to watch after a release

- Logs where `event = tool_call` and `outcome = error`: compare the rate with before the release, and look for new `errorType` values.
- Spans for `db.transaction` that are slower than usual.
- The `supplyloop-events-dlq` queue: it should stay empty.
- Workflow instances stuck in `errored`.
