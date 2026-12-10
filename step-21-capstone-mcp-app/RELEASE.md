# RELEASE.md: how a change reaches production, and how to undo it

## Environments

| | Local dev | Staging | Production |
| --- | --- | --- | --- |
| Worker | `wrangler dev` (top level of `wrangler.jsonc`) | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| URL | http://localhost:8787/mcp | https://learn-mcp-step-21-staging.awaismudasir10.workers.dev/mcp | https://learn-mcp-step-21.awaismudasir10.workers.dev/mcp |
| Sign-in (D1) | local | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Business data (Neon project `stockroom-inventory`) | local Postgres or a dev branch (`.env`) | `staging` branch | `main` branch |
| Hyperdrive (caching off) | local connection string | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Settings cache (KV) | local | `learn-mcp-step-21-staging-tenant-cache` | `learn-mcp-step-21-tenant-cache` |
| Workflow | local | `learn-mcp-step-21-staging-po-approval` | `learn-mcp-step-21-po-approval` |
| Stripe (test mode) | `stripe listen` | its own webhook endpoint | its own webhook endpoint |
| Secrets | `.dev.vars` | `wrangler secret put NAME --env staging` | `wrangler secret put NAME --env production` |

Nothing is shared between environments, so a staging test can never read or change a production company's data or settings. The top level of `wrangler.jsonc` has placeholder ids, so a bare `wrangler deploy` fails rather than reaching either environment.

**Custom domain:** none, on purpose (zero-cost path). The free `workers.dev` address works the same in Claude and ChatGPT. To add one later: Workers & Pages, the Worker, **Settings → Domains & Routes → Add custom domain**, then change `BETTER_AUTH_URL` for that environment and reconnect clients (the token audience is the URL).

## Release checklist

1. **Version.** Bump `version` in `package.json` (patch: a fix; minor: a new tool or field; major: a removed or renamed tool, which breaks saved prompts). Add a line to the changelog below.
2. **Database first.** If the change has a Neon migration, it must work with the *old* code too (add columns, never rename or drop in the same release). Apply it with `node scripts/migrate.ts --target=staging`, then later `--target=prod`. CI has no owner connection strings, so this is the one manual step.
3. **Push to main.** CI runs the architecture check, the typecheck, the cross-tenant suite and all tests, then deploys staging and runs `scripts/smoke.ts` (including the cross-tenant check on the deployed database) and the eval gate.
4. **Check staging by hand** for anything new: the affected prompts of `evals/manual-pass.md` in Claude and ChatGPT, connected to the staging URL.
5. **Approve production** in GitHub (Actions, the run, **Review deployments**). CI deploys and runs the smoke test on production.
6. **Gradual rollout (optional, for a risky change):** instead of the CI deploy, upload a version and send part of the traffic to it:
   ```
   npx wrangler versions upload --env production
   npx wrangler versions deploy <new>@10% <current>@90% --env production
   ```
   Watch it, then move to 100%. Every request is served by one version from start to end.
7. **Watch for 30 minutes** (OBSERVABILITY.md): `outcome = error` lines by tool, `durationMs` compared with before, the `postgres.transaction` spans, and Workflow runs that failed or are stuck on one step. Any new error class or a rise in errors means roll back first and investigate after.

## Rollback

The code rolls back in seconds. The database doesn't roll back, which is why migrations must be backward compatible (checklist item 2).

```
npx wrangler deployments list --env production      # find the last good version
npx wrangler rollback <version-id> --env production --message "why"
```

Or in the dashboard: Workers & Pages, `learn-mcp-step-21`, **Deployments**, then **Rollback** on the last good one. Then:

- Run `node scripts/smoke.ts --env=production`.
- Rollback doesn't change secrets or bindings: if the release changed one of those, set it back too.
- Revert the commit on main, so the next push doesn't redeploy the bad code.
- If a migration was the problem, write a new migration that fixes forward; never edit an applied one.

## Practice rollback

Not yet done for this product. Step 18's drill (deploy a practice release, list deployments, roll back, smoke-test) applies unchanged with `learn-mcp-step-21`. Write the version ids and the time it took here when you do it. Note: `wrangler secret put` also creates a version, so pick the last version *after* the secrets were set.

**Workflow runs and rollback:** a purchase order's run keeps going on the code it started with only until its next step; after a rollback, its next step runs the rolled-back code. So a change to `src/purchasing/workflow.ts` must keep step names and the event payloads (`src/purchasing/contracts.ts`) the same, or waiting orders can't resume.

## Changelog

- **1.0.0 (2026-12-10):** Stockroom Inventory, first release: stock, suppliers and catalogue, purchase orders with an approval Workflow, a draft purchase order in a Durable Object, five widgets, self-serve plans in Stripe test mode, staging and production.
