# RELEASE.md: how a change reaches production, and how to undo it

## Environments

| | Local dev | Staging | Production |
| --- | --- | --- | --- |
| Worker | `wrangler dev` (top level of `wrangler.jsonc`) | `learn-mcp-step-20-staging` | `learn-mcp-step-20` |
| URL | http://localhost:8787/mcp | https://learn-mcp-step-20-staging.awaismudasir10.workers.dev/mcp | https://learn-mcp-step-20.awaismudasir10.workers.dev/mcp |
| Sign-in (D1) | local | `learn-mcp-step-20-staging-auth` | `learn-mcp-step-20-auth` |
| Business data (Neon) | `step-20-dev` branch (`.env`) | `step-20-staging` branch | `step-18` branch |
| Hyperdrive | local connection string | `learn-mcp-step-20-staging`, `...-staging-tenant-enterprise` | `learn-mcp-step-20`, `...-tenant-enterprise` |
| Settings cache (KV) | local | `learn-mcp-step-20-staging-settings` | `learn-mcp-step-20-settings` |
| Queues, Workflow | local | `learn-mcp-step-20-staging-*` | `learn-mcp-step-20-*` |
| Outbox sweeper cron | none | **none** (free plan: 5 crons per account) | every 10 minutes |
| Secrets | `.dev.vars` | `wrangler secret put NAME --env staging` | `wrangler secret put NAME --env production` |

Nothing is shared between environments, so a staging test can never read or change a production company's data or settings. The top level of `wrangler.jsonc` has placeholder ids, so a bare `wrangler deploy` fails rather than reaching either environment.

**Custom domain:** none, on purpose (zero-cost path). The free `workers.dev` address works the same in Claude and ChatGPT. To add one later: Workers & Pages, the Worker, **Settings → Domains & Routes → Add custom domain**, then change `BETTER_AUTH_URL` for that environment and reconnect clients (the token audience is the URL).

## Release checklist

1. **Version.** Bump `version` in `package.json` (patch: a fix; minor: a new tool or field; major: a removed or renamed tool, which breaks saved prompts). Add a line to the changelog below.
2. **Database first.** If the change has a Neon migration, it must work with the *old* code too (add columns, never rename or drop in the same release). Apply it with `node scripts/migrate.ts --all --target=staging`, then later `--target=prod`. CI has no owner connection strings, so this is the one manual step.
3. **Push to main.** CI runs the architecture check, the typecheck, the cross-tenant suite, all tests and the retrieval eval, then deploys staging and runs `scripts/smoke.ts` (including the cross-tenant check on the deployed database) and the eval gate.
4. **Check staging by hand** for anything new: the affected rows of `TEST-PLAN.md` in Claude and ChatGPT, connected to the staging URL.
5. **Approve production** in GitHub (Actions, the run, **Review deployments**). CI deploys and runs the smoke test on production.
6. **Gradual rollout (optional, for a risky change):** instead of the CI deploy, upload a version and send part of the traffic to it:
   ```
   npx wrangler versions upload --env production
   npx wrangler versions deploy <new>@10% <current>@90% --env production
   ```
   Watch it, then move to 100%. Every request is served by one version from start to end.
7. **Watch for 30 minutes** (OBSERVABILITY.md): `outcome = error` lines by tool, `durationMs` compared with before, the `postgres.transaction` spans, queue backlog and dead-letter counts, Workflow failures. Any new error class or a rise in errors means roll back first and investigate after.

## Rollback

The code rolls back in seconds. The database doesn't roll back, which is why migrations must be backward compatible (step 2).

```
npx wrangler deployments list --env production      # find the last good version
npx wrangler rollback <version-id> --env production --message "why"
```

Or in the dashboard: Workers & Pages, `learn-mcp-step-20`, **Deployments**, then **Rollback** on the last good one. Then:

- Run `node scripts/smoke.ts --env=production`.
- Rollback doesn't change secrets, bindings or the cron: if the release changed one of those, set it back too.
- Revert the commit on main, so the next push doesn't redeploy the bad code.
- If a migration was the problem, write a new migration that fixes forward; never edit an applied one.

## Practice rollback (done 2026-12-09)

1. Deployed a practice release: `npx wrangler deploy --env production --message "practice release for the rollback drill"` (version `3628032d`).
2. `npx wrangler deployments list --env production` showed the last good version, `cbe1fe63`.
3. `npx wrangler rollback cbe1fe63-2319-4971-905e-56037f7f0e31 --env production --message "rollback drill: back to the last good release"`: "Worker Version cbe1fe63… has been deployed to 100% of traffic."
4. `node scripts/smoke.ts --env=production`: "Smoke test passed."

About a minute end to end. Note: `wrangler secret put` also creates a version, so pick the last version *after* the secrets were set, or the rollback can bring back an old secret.

## Changelog

- **0.1.0 (step 18):** staging and production environments, CI/CD with approval, smoke test, release and rollback process.
