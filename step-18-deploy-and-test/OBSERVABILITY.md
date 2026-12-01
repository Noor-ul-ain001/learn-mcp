# Observability: where to look when something breaks

The `learn-mcp-step-18` Worker writes three kinds of signal. All of them are in the Cloudflare dashboard under **Workers & Pages → learn-mcp-step-18 → Observability**, and none of them holds arguments, emails, customer names, notes, tokens or connection strings.

| Signal | What it is | Where |
|---|---|---|
| **Tool call log** | One JSON line per `tools/call`: `event: "tool_call"`, `tool`, `orgId`, `userId`, `requestId`, `durationMs`, `outcome` (`ok`, `error`, `refused`, `confirmation_requested`), `errorType` (for example `tool_error`, `jsonrpc_-32602`, `http_401`) | Observability → **Logs**, filter `event = tool_call` |
| **Spans** | JSON lines around the slow or risky parts: `db.transaction` (every Neon transaction, with `orgId` and `tier`), `queue.send` (events), `queue.sendBatch` (imports), `workflow.create` (reports). Each has `durationMs` and `ok`, plus `errorType` when it failed | Logs, filter `span = db.transaction` and so on |
| **Traces** | Cloudflare's automatic traces of each request: the fetch, D1 queries, KV reads, queue sends, Durable Object calls and Workflow steps, in order with timings | Observability → **Traces**, open a request |
| **Audit log** | The step 16 `audit_log` table in Neon: who called which tool, when, and the outcome. It's kept for incidents, not for debugging | `npm run sql`, then `SELECT * FROM audit_log WHERE org_id = '...' ORDER BY at DESC LIMIT 50` |

Everything is switched on in `wrangler.jsonc` (`observability.logs` and `observability.traces`, sampling 1 = every request). Lower `head_sampling_rate` if traffic grows.

## When something breaks

| Symptom | First place to look | Usually |
|---|---|---|
| Claude says "Authorization with step-18 failed" | Logs for `/api/auth/oauth2/token` with status 500 | `BETTER_AUTH_SECRET` differs from the other steps (they share one D1). Set it again from `.dev.vars`, then `DELETE FROM jwks` if it still fails |
| A tool says "the sales database could not be reached" | `span = db.transaction` with `ok = false`; the `errorType` and the trace's Hyperdrive call | A migration is missing on the production `step-10` branch, or the Hyperdrive config or password changed |
| A tool is slow | The trace of that request; `tool_call.durationMs` against `db.transaction.durationMs` | Several transactions in one call, or a cold Hyperdrive connection |
| Events or imports never arrive | Queues → `events-step-18` or `order-imports-step-18`: backlog and the dead-letter queue; logs `events: message failed` | The consumer keeps failing (often a missing table), so messages retry and then land in the DLQ |
| A report stays "running" | Workflows → `learn-mcp-step-18-sales-report` → the instance; `span = workflow.create` | A step is retrying, or it waits for confirmation or approval |
| A user is refused unexpectedly | `tool_call` with `outcome = refused`, and the `audit_log` row | Role policy (admin tools), or a confirmation that was changed, expired or already used |
| One company sees another's data | Stop, and treat it as a security incident. Use `audit_log` for who called what, then run `npm test` (`tests/tenancy`) | It shouldn't happen: row-level security plus tenant-scoped names. A failing cross-tenant test points at the leak |

## Live tail

```bash
npx wrangler tail learn-mcp-step-18 --format pretty
```

A tool call shows up as one invocation: its spans first, then its `tool_call` line. The `requestId` on the `tool_call` line (and on queue spans) is the request's `cf-ray`, and the dashboard groups every line of an invocation together, so you can follow one call end to end.
