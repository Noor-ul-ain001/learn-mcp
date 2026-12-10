# Step 18 notes: deploy and test

**Live MCP URL (production):** https://learn-mcp-step-18.awaismudasir10.workers.dev/mcp
Staging: https://learn-mcp-step-18-staging.awaismudasir10.workers.dev/mcp

## What changed

- **Environments** in `wrangler.jsonc`: the top level is local dev and the tests only (placeholder ids, so a bare `wrangler deploy` fails); `env.staging` and `env.production` each list their own D1, KV, Hyperdrive (Neon branches `step-18-staging` and `step-18`), queues, Workflow and rate-limit namespace. Nothing is shared between them. Table in `RELEASE.md`.
- **npm scripts:** `deploy:staging`, `deploy:production` (`deploy` = production), `auth:migrate:staging`, `auth:migrate:production`, `smoke`.
- **Scripts:** the database scripts take `--target=staging` (`STAGING_*` variables in the git-ignored `.env.owner`). `scripts/remote.ts` holds the OAuth sign-in and JSON-RPC calls to a deployed server, shared by `scripts/evals.ts` (now with `--env=` and a `--min-pass=` gate) and the new `scripts/smoke.ts`.
- **Smoke test** (`scripts/smoke.ts`, free): discovery and the 401 challenge, `tools/list`, then two brand-new companies: A changes a setting to a random value, and B must not see it. This is the tenant-isolation check against the deployed database, Hyperdrive and cache, which the local suite can't reach. A read-only token must be refused on a write tool.
- **CI/CD** (`.github/workflows/step-18.yml`): every push runs the architecture check, typecheck, cross-tenant suite, all tests and the retrieval eval. A push to main then deploys staging, smoke-tests it and runs the eval gate. Production waits for a person to approve the `production` environment, then deploys and smoke-tests.
- **Eval gate, zero-cost:** with an `ANTHROPIC_API_KEY` secret the gate runs `evals.ts --choice-only --min-pass=0.9` and blocks the release below 90%. I have no API credits, so the gate runs the free dry run (every expected tool exists) and the manual pass is the evidence ([The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md)).
- **No custom domain** (zero-cost): the free `workers.dev` address works the same in both clients. `RELEASE.md` says how to add one.
- `RELEASE.md` (versioning, changelog, gradual rollout with `wrangler versions`, what to watch, rollback) and `TEST-PLAN.md` (28 checks in claude.ai, Claude Desktop and ChatGPT).

## Results (2026-12-09)

- Tests: **25 files, 262 tests passed**; typecheck and architecture check clean.
- `node scripts/smoke.ts --env=staging`: **8 of 8 checks passed**, including "company B does NOT see company A's value (tenant isolation)".
- `node scripts/smoke.ts --env=production`: **8 of 8 passed**.
- `node scripts/evals.ts --dry-run --env=staging`: 30 tools, every expected tool exists.
- **Practice rollback:** deployed a practice release, rolled production back to the last good version with `wrangler rollback`, and the smoke test passed afterwards. Details in `RELEASE.md`.

## Setup and free-plan limits

- Created: D1 `learn-mcp-step-18-auth` and `learn-mcp-step-18-staging-auth` (auth migrations applied), KV `...-settings` for each, 8 queues, Neon branches `step-18` and `step-18-staging` from `step-17`, four Hyperdrive configs (caching off), secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` per environment (each new and random).
- Retired steps 13 and 14 (Worker, D1 exported first outside the repo, Hyperdrive) to stay within the free plan's 10 Hyperdrive configs.
- **Cron triggers:** the Workers Free plan allows 5 per account. Staging has no outbox-sweeper cron (`"triggers": { "crons": [] }`). For production I removed the cron from the live step 16 and 17 Workers (their events still go through the queue; only the safety-net sweeper stopped there). Step 15, where Events is graded, keeps its sweeper.
- Staging's Neon branch is a copy of step 17's data at branch time; its sign-in database is new, so no production user can sign in to staging, and the reverse.

## To do by hand

- [ ] In the GitHub fork: add the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets, and a `production` environment with yourself as a required reviewer (Settings, Environments), then the repository variable `CLOUDFLARE_DEPLOY` set to `true`. All of it is free. Until then CI runs the tests and skips the deploy jobs.
- [x] Run part of `TEST-PLAN.md` against production in claude.ai: 8 checks, all pass (10 Dec 2026).
- [ ] The rest of `TEST-PLAN.md`, and the run in ChatGPT.
- [ ] Project defence video (milestone), with its link here.

**Defence video:**

## Screenshots

Taken on 10 Dec 2026 in claude.ai against production (`learn-mcp-step-18.awaismudasir10.workers.dev`):

- `claude.png`: test plan #4, "How did sales go month by month this year?" The sales chart widget (`get_sales_summary`).
- `claude-abstain.png`: #9, a question the policies don't cover (weather in Lahore). The policy search found no rule close enough, so it gave no answer.
- `claude-confirm-clear.png`: #19, clearing the draft asks me to type CLEAR first. I declined, and the draft was kept.
- `chatgpt.png`: ChatGPT, taken earlier.

## Reflection

- What I learned: A production deploy needs a checklist: secrets, migrations, a staging run and a test in every client, Claude and ChatGPT.
- What was hard and how I got past it: The staging job in CI failed because it needed a Cloudflare token I had not added. I made the job run only when a repository variable turns it on, so CI stays green until I set up the token. My free account also reached its limits, so I learned to spread the steps over more free accounts.
- What I will learn next on my own: I want to learn safer releases, like rolling out a new version to a few users first and rolling back fast.
