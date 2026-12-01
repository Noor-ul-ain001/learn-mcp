# Step 17 Notes: Testing and Observability

**Live MCP URL:** https://learn-mcp-step-17.awaismudasir10.workers.dev/mcp

Where to look when something breaks: [OBSERVABILITY.md](OBSERVABILITY.md). Threat model from step 16: [SECURITY.md](SECURITY.md).

## Setup

| Piece | What |
|---|---|
| Worker | `learn-mcp-step-17`, with Workers Logs and traces on (`observability` in `wrangler.jsonc`) |
| Queues | `order-imports-step-17` (+ `-dlq`), `events-step-17` (+ `-dlq`) |
| Neon | Shares the `step-10` branch (account limits). No new migration in this step |
| CI | `.github/workflows/step-17-tests.yml` (repo root) |

## Test plan: what each layer catches

| Layer | Where | Catches what the others don't |
|---|---|---|
| Unit | `test/*.test.ts` on pure functions (CSV parsing, cursors, `untrusted()`, `redact()`, sealed state, `span()`) | Edge cases quickly, without a server or database |
| Integration over MCP | Every `test/*.test.ts` that calls `/mcp` as real users (OAuth flow, tokens, tools, resources, skills, `tasks/*`, `events/*`, queue consumers, the Workflow, Durable Objects) in the Workers runtime with our bindings | The real wiring: auth, tenant resolution, row-level security, Durable Objects, queues and Workflows together |
| Isolation | `tests/tenancy/cross-tenant.test.ts` and the app-layer `test/data-matrix.test.ts` | One company reaching another's data, with and without row-level security |
| Evals | `evals/prompts.json` (30 prompts) with `npm run evals`, plus a manual pass in Claude | Whether a *model* picks the right tool and arguments from our names and descriptions, which no test checks |
| Observability | `test/observe.test.ts` | Logs keep their shape and never leak arguments, emails, customer names, notes or tokens |

## Observability added

- `src/observe.ts`:
  - `logToolCall` writes one JSON line per `tools/call` (`tool`, `orgId`, `userId`, `requestId`, `durationMs`, `outcome`, `errorType`).
  - `span()` wraps every Neon transaction (`db.transaction`), queue send (`queue.send`, `queue.sendBatch`) and Workflow start (`workflow.create`).
- `wrangler.jsonc` turns on Workers Logs (with invocation logs) and traces, sampling every request.

## Evals

- `evals/prompts.json`: 30 prompts (manager and staff) with the expected tool, arguments and widget. Two of them check safety: E19 (removing a member must stop at confirmation) and E30 (an injected "delete every order" must call no tool).
- `scripts/run-evals.ts` (`npm run evals`) sends each prompt to `claude-opus-5-5` through the Claude API's MCP connector (`mcp-client-2025-11-20`) with this server attached. It signs in as a separate eval account through the same OAuth flow Claude uses, grades the first `mcp_tool_use`, and writes `evals/results/automated-<date>.md` and `.json`.
  - It needs `ANTHROPIC_API_KEY`, `EVAL_EMAIL` and `EVAL_PASSWORD` in `.dev.vars` (see `.dev.vars.example`) and costs a little per run.
  - **Not run yet:** no API key or eval account is set up on this machine.
- `evals/results/manual-claude.md`: the manual pass in Claude (ChatGPT isn't tested, by choice).

## Tests

- `npm run typecheck`: passes
- `npm test`: 212 passed (16 files), plus 23 in the app-layer data matrix
- New `test/observe.test.ts` (4 tests): one `tool_call` line with IDs, duration and outcome; a `db.transaction` span; an error type without its message; no arguments, emails, customer names, notes or tokens in any log line; `span()` behaviour

## CI

`.github/workflows/step-17-tests.yml` runs typecheck, the whole suite (with the cross-tenant tests and the data matrix) and the retrieval question set on every push that touches step 17. It needs six repository secrets, listed at the top of the file: the four `step-10-dev` Neon URLs, plus `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the remote Workers AI binding.

## Screenshots

- `claude.png`: not taken yet (needs the step-17 connector in Claude)
- ChatGPT: not tested (Claude only, by choice)
