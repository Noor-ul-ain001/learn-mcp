# Step 17 Notes: Testing and Observability

**Live MCP URL:** https://learn-mcp-step-17.awaismudasir10.workers.dev/mcp

When something breaks, I look in [OBSERVABILITY.md](OBSERVABILITY.md). My threat model from step 16 is in [SECURITY.md](SECURITY.md), and the boundaries of the server are in [ARCHITECTURE.md](ARCHITECTURE.md).

## How I set it up

| Piece | What it is |
|---|---|
| Worker | `learn-mcp-step-17`, with Workers Logs and traces turned on (`observability` in `wrangler.jsonc`) |
| Queues | `order-imports-step-17` and `events-step-17`, each with its own dead letter queue |
| Neon | Shares the `step-10` branch because of my account limits. This step has no new migration |
| CI | `.github/workflows/step-17-tests.yml` at the repo root |

## My test plan: what each layer catches

| Layer | Where | What it catches that the others miss |
|---|---|---|
| Unit | `test/*.test.ts` on pure functions (CSV parsing, cursors, `untrusted()`, `redact()`, sealed state, `span()`) | Edge cases, quickly, without a server or database |
| Integration over MCP | Every `test/*.test.ts` that calls `/mcp` as a real user (the OAuth flow, tokens, tools, resources, skills, `tasks/*`, `events/*`, queue consumers, the Workflow and Durable Objects), in the Workers runtime with my bindings | The real wiring of auth, tenant resolution, row level security, Durable Objects, queues and Workflows working together |
| Isolation | `tests/tenancy/cross-tenant.test.ts` and the app layer `test/data-matrix.test.ts` | One company reaching another's data, with and without row level security |
| Architecture | `scripts/check-architecture.sh` (`npm run check:architecture`) | A change that crosses a boundary in `ARCHITECTURE.md`, such as a tool opening its own database connection |
| Evals | `evals/prompts.json` (30 prompts) with `npm run evals`, plus a manual pass in Claude | Whether a *model* picks the right tool and arguments from my names and descriptions, which no test can check |
| Observability | `test/observe.test.ts` | Logs keeping their shape and never leaking arguments, emails, customer names, notes or tokens |

## The observability I added

In `src/observe.ts`, `logToolCall` writes one JSON line for each `tools/call`, with `tool`, `orgId`, `userId`, `requestId`, `durationMs`, `outcome` and `errorType`. `span()` wraps every Neon transaction (`db.transaction`), every queue send (`queue.send`, `queue.sendBatch`) and every Workflow start (`workflow.create`). In `wrangler.jsonc` I turned on Workers Logs (with invocation logs) and traces, sampling every request.

## My evals

`evals/prompts.json` has 30 prompts from a manager and from staff, each with the expected tool, arguments and widget. Two of them check safety: E19, where removing a member must stop at the confirmation, and E30, where an injected "delete every order" must call no tool.

`scripts/run-evals.ts` (`npm run evals`) sends each prompt to `claude-opus-5-5` through the Claude API's MCP connector (`mcp-client-2025-11-20`) with this server attached. It signs in as a separate eval account through the same OAuth flow Claude uses, grades the first `mcp_tool_use`, and writes `evals/results/automated-<date>.md` and `.json`. It needs `ANTHROPIC_API_KEY`, `EVAL_EMAIL` and `EVAL_PASSWORD` in `.dev.vars` (see `.dev.vars.example`), and each run costs a little. **I have not run it yet**, because the Claude API's MCP connector needs a paid Anthropic API key, which I do not have. The script is ready and runs as soon as a key is added; until then the automated eval is missing, not passed.

`evals/results/manual-claude.md` holds my manual pass in Claude. I chose not to test in ChatGPT.

## What my tests prove

`npm run typecheck` passes, and `npm test` passes 212 tests in 16 files, plus 23 in the app layer data matrix. My new `test/observe.test.ts` has 4 tests. They check for one `tool_call` line with the IDs, duration and outcome, a `db.transaction` span, an error type without its message, no arguments, emails, customer names, notes or tokens in any log line, and how `span()` behaves.

## CI

`.github/workflows/step-17-tests.yml` runs the architecture check, the typecheck, the whole suite (including the cross tenant tests and the data matrix) and the retrieval question set on every push that touches step 17. It needs six repository secrets, which are listed at the top of the file: the four `step-10-dev` Neon URLs, plus `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the remote Workers AI binding.

## My screenshots

I have not taken `claude.png` yet, because I need to add the step 17 connector in Claude first. I chose to test only in Claude, so there is no ChatGPT screenshot.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
