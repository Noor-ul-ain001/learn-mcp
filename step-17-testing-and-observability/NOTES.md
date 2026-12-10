# Step 17 notes: testing and observability

**Live MCP URL:** https://learn-mcp-step-17.learn-mcp-steps-16-17.workers.dev/mcp

> **Redeployed on 2026-12-10 to a fourth Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-17.awaismudasir10.workers.dev/mcp`. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to another free account, with its own D1 sign-in database, settings KV namespace, Hyperdrive configs and queues on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-17`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-17` (project `learn-mcp-step14`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-17-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

## Test plan

| Layer | What it covers | What it catches that the others don't |
| --- | --- | --- |
| Unit (Workers runtime) | Tenant helpers, the retrieval splitter and thresholds, confirmation sealing, scopes, spans and log lines (`test/observability.test.ts`, `test/retrieval/units.test.ts`, `test/tenancy/tenant-helpers.test.ts`) | A wrong rule in one function, found in milliseconds, with the exact input that breaks it |
| Integration over MCP | Every tool, resource, prompt and widget called over JSON-RPC with real OAuth tokens: the Durable Object drafts, queue consumers, the Workflow, Tasks, Events (`orders`, `sales`, `user-state`, `imports`, `reports`, `tasks`, `events`, `widgets`, `tool-contract`) | Wiring: the guard, the token, the tenant context, the schema the model actually sees |
| Isolation (cross-tenant) | Two and three companies side by side: reads, writes, background work, removals and demotions mid-run (`test/tenancy/*`, `isolation`, `data-matrix`, `connector-role`) | A leak between companies, the one bug that fails the step outright |
| Security | Tokens, scopes, sealed confirmations, injection, audit (`hardening`, `security`) | An attacker's path, not a user's |
| Retrieval eval (CI) | 12 policy questions and 6 product questions, found-in-top-three and abstentions against `evals/baseline.json` | A search that got worse while every test still passes |
| Tool-choice eval | 30 prompts in `evals/prompts.json`: does the model pick the right tool and widget? | Descriptions the model misreads, overlapping tools. Only a model can show this |

Test result (2026-12-09): **25 files, 262 tests passed** in the Workers runtime (`npm test`), typecheck clean, architecture check passed.

## Evals: the zero-cost path

I have no Claude API credits, so I followed [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md):

- `npm run evals` (`scripts/evals.ts`) is written: part 1 sends each prompt with the server's own `tools/list` definitions to the Claude API and checks the chosen tool and arguments; part 2 runs the 20 read-only prompts through the MCP connector. It is **not run**, because it needs credits.
- Its free `--dry-run` signs in to the live server through OAuth (read scope only), reads `tools/list` and checks that every expected tool exists. Result against the live server: `tools/list: 30 tools. Prompts: 30 (20 read-only for the connector run). Dry run: every expected tool exists. No Claude API call was made (free).`
- The evidence is the manual pass: all 30 prompts by hand in claude.ai and in ChatGPT, first pass and final, in `evals/manual-pass.md`. Claude first pass (10 Dec 2026): **27 of 30** chose the expected tool, and 3 asked a question first (P18, P26, P28). The tool for each prompt was read from the Worker's `tool_call` log lines, saved in `evals/claude-pass-tool-calls.txt`. The ChatGPT pass is still to do.

## Observability

- Every tool call writes one `tool_call` JSON line (org, user, request id, tier, tool, write, outcome, reason, duration) and never arguments or row data (`src/observability/log.ts`, `src/security/audit.ts`).
- Workers Logs and traces are on in `wrangler.jsonc`. Custom spans: `mcp.tool <name>`, `postgres.transaction`, `queue.send …`, `workflow.create sales-report`, `workers-ai.embed` (`src/observability/trace.ts`).
- `OBSERVABILITY.md` says where to look for each kind of failure.

## Architecture check

`ARCHITECTURE.md` has 13 rules; `scripts/check-architecture.sh` checks the 10 a search can check (R1 to R10), and CI runs it first.

The first run failed on code I had not changed: R9 ("no tool input takes a company or user id") flagged `src/reports/contracts.ts:28`, the Workflow's approval event payload (`userId`). That payload is not a tool input (the Workflow checks it against the run's own envelope), so **the rule was wrong, not the code**: R9 now searches only `src/tools` and the widget contracts.

The deliberate break (a direct driver import in `src/tools/get-order.ts`, not committed, then undone) printed:

```
FAIL [R1 only src/db.ts imports the Postgres driver]: src/tools/get-order.ts:1: import { Client } from "pg"; // deliberate break for the architecture check
FAIL [R2 only src/db.ts opens a transaction, takes the connector role or sets the tenant]: src/tools/get-order.ts:2: const rogue = new Client({ connectionString: "" });
...
Architecture check FAILED: 2 rule(s) broken. See ARCHITECTURE.md.
```

After undoing it: `Architecture check passed: every rule in ARCHITECTURE.md holds.`

## CI

`.github/workflows/step-17.yml`: on every push to this folder it runs the architecture check, the typecheck, the cross-tenant suite on its own, all tests and the retrieval question set. No secrets and no paid services.

## Setup (what was created)

- Copied from step 16; Worker `learn-mcp-step-17`; D1 `learn-mcp-step-17-auth`; KV `learn-mcp-step-17-settings`; four queues `learn-mcp-step-17-*`; Neon branch `step-17` from `step-16`; Hyperdrive `learn-mcp-step-17` and `learn-mcp-step-17-tenant-enterprise` (caching off); rate limit namespace 1017.
- Step 12's Worker, D1 and Hyperdrive configs were retired to stay inside the free plan (D1 exported first, outside the repo).
- Secrets: `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY`, each new and random.

## Still to do by hand

- [x] Manual eval pass in claude.ai (first pass, 27/30).
- [ ] The same pass in ChatGPT, then the tool-set review at the end of `evals/manual-pass.md`.
- [ ] Trigger a few tool calls from Claude and ChatGPT, then screenshot the logs, one trace and the metrics in the dashboard.
- [ ] Screenshot of a trace in the Cloudflare dashboard.

## Screenshots

- `ci-passing.png`: GitHub Actions run #3 of `step-17.yml` passing, with the Vitest report (5 test files, 60 tests passed).
- `claude.png`: eval prompt P01 in claude.ai. Claude chose `get_sales_summary` and the sales chart widget shows (279 orders, revenue 1,798,680).
- `chatgpt.png`: ChatGPT, taken on the first account.

## Reflection

- What I learned: Tests show the code works, but only an eval shows whether the model picks the right tool. Logs and traces show what happened on the live server, without logging private data.
- What was hard and how I got past it: I had no Claude API credits, so I could not run the automatic eval. I did the eval by hand in claude.ai and read the server's own log lines to see which tool each prompt really called. 27 of 30 were right, and 3 asked me a question first.
- What I will learn next on my own: I want to learn how to write better tool descriptions so the model asks fewer questions, and how to set alerts on the metrics.
