# OBSERVABILITY.md: where to look when something breaks

The server writes three kinds of signal. All three are on in `wrangler.jsonc` (`observability.logs` and `observability.traces`, sampling 100%). Open them in the Cloudflare dashboard: **Workers & Pages → learn-mcp-step-20 → Observability**.

## 1. Logs: one JSON line per tool call

`src/security/audit.ts` writes a `tool_call` line for every call, through `src/observability/log.ts`:

```json
{"level":"info","event":"tool_call","org":"…","user":"…","requestId":"…","tier":"shared","tool":"list_orders","write":false,"outcome":"ok","detail":null,"durationMs":184}
```

| Field | Meaning |
| --- | --- |
| `org`, `user`, `requestId` | Ids only, from the verified token. Never names, emails or arguments |
| `tier` | `shared` or `dedicated`, so you know which database to suspect |
| `outcome` | `ok`, `error`, `refused` or `confirmation_required` |
| `detail` | The reason, chosen by the server (`rate_limited`, `confirmation_mismatch`, `exception`). Never caller text |
| `durationMs` | The whole call, including the database |

Other events: `tool_failure` (an exception inside a tool: its error class only), `postgres_connection_error`, `tenant_misconfigured` (a dedicated company with no database binding), `audit_write_failed` and `events_send_failed`. Write tools also go to the `tool_audit` table in Postgres (step 16), which is the record to trust. Logs are the place to search.

**Useful queries** (Observability → Logs → Query builder, or `npx wrangler tail --format json`):

- Errors in the last hour: `event = tool_call AND outcome = error`
- One company's calls: `org = <orgId>`
- Slow calls: `event = tool_call AND durationMs > 2000`
- Rate limiting: `detail = rate_limited`

## 2. Traces: the path of one request

Cloudflare records the request and every binding call by itself (Hyperdrive, KV, D1, Queues, Workflows, Durable Objects). `src/observability/trace.ts` adds our own spans, each tagged with the company and tier but never data:

| Span | Where | Tells you |
| --- | --- | --- |
| `mcp.tool <name>` | `src/security/guard.ts` | The whole tool call, and its `stockroom.outcome` |
| `postgres.transaction` | `src/db.ts` | Time in Postgres for each transaction, and whether it wrote |
| `queue.send order-imports`, `queue.send events` | `src/tools/imports.ts`, `src/events/outbox.ts` | Background work being queued |
| `workflow.create sales-report` | `src/tools/reports.ts`, `src/tools/report-task.ts` | A report run starting |
| `workers-ai.embed` | `src/retrieval/embed.ts` | Time spent making embeddings |

Open **Observability → Traces**, filter on `mcp.tool = <tool>` or `stockroom.org = <orgId>`, and open one trace. A slow call is usually a long `postgres.transaction` (a missing index, or a cold Hyperdrive connection) or a long `workers-ai.embed`.

## 3. Metrics

**Workers & Pages → learn-mcp-step-20 → Metrics** shows requests, errors, CPU time and duration. Queues (**Queues → learn-mcp-step-20-order-imports**) show backlog, retries and dead-lettered messages. Workflows (**Workflows → learn-mcp-step-20-sales-report**) show each run and the step it failed on.

## When something breaks

| Symptom | Look first at |
| --- | --- |
| A client says "tool failed" | Logs: `outcome = error` for that `tool`, then its trace |
| Everything returns 401 | `/.well-known/oauth-protected-resource/mcp` and the token's scopes; the `BETTER_AUTH_SECRET` secret |
| One company sees errors, others don't | Logs filtered by `org`; check `tier`: a dedicated company's Hyperdrive config |
| Imports never finish | Queue metrics: backlog and the dead-letter queue; `get_import_status` |
| A report is stuck | The Workflow instance in the dashboard: which step, and its retries |
| Slow answers | Traces: compare `postgres.transaction` and `workers-ai.embed` with the whole `mcp.tool` span |

## What is never logged

Tool arguments, row values, customer names, email addresses, tokens, secrets and error messages (they can carry row values): only error class names and Postgres error codes. `test/hardening.test.ts` checks this.

**Sampling:** 100% is fine at bootcamp traffic and inside the free plan's limits. Lower `head_sampling_rate` when traffic grows.
