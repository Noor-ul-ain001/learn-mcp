# OBSERVABILITY.md: where to look when something breaks

The server writes three kinds of signal. All three are on in `wrangler.jsonc` (`observability.logs` and `observability.traces`, sampling 100%). Open them in the Cloudflare dashboard: **Workers & Pages → learn-mcp-step-21 → Observability**.

## 1. Logs: one JSON line per tool call

`src/security/audit.ts` writes a `tool_call` line for every call, through `src/observability/log.ts`:

```json
{"level":"info","event":"tool_call","org":"…","user":"…","requestId":"…","tier":"shared","tool":"list_products","write":false,"outcome":"ok","detail":null,"durationMs":184}
```

| Field | Meaning |
| --- | --- |
| `org`, `user`, `requestId` | Ids only, from the verified token. Never names, emails or arguments |
| `tier` | Always `shared` in this product (the field stays so a dedicated tier can be added later) |
| `outcome` | `ok`, `error`, `refused` or `confirmation_required` |
| `detail` | The reason, chosen by the server (`rate_limited`, `confirmation_mismatch`, `exception`). Never caller text |
| `durationMs` | The whole call, including the database |

Other events: `tool_failure` (an exception inside a tool: its error class only), `postgres_connection_error`, `audit_write_failed`, `stripe_webhook_refused` and `stripe_webhook_ignored`. Write tools also go to the `tool_audit` table in Postgres, which is the record to trust. Logs are the place to search.

**Useful queries** (Observability → Logs → Query builder, or `npx wrangler tail --format json`):

- Errors in the last hour: `event = tool_call AND outcome = error`
- One company's calls: `org = <orgId>`
- Slow calls: `event = tool_call AND durationMs > 2000`
- Rate limiting: `detail = rate_limited`

## 2. Traces: the path of one request

Cloudflare records the request and every binding call by itself (Hyperdrive, KV, D1, Workflows, Durable Objects). `src/observability/trace.ts` adds our own spans, each tagged with the company and tier but never data:

| Span | Where | Tells you |
| --- | --- | --- |
| `mcp.tool <name>` | `src/security/guard.ts` | The whole tool call, and its `stockroom.outcome` |
| `postgres.transaction` | `src/db.ts` | Time in Postgres for each transaction, and whether it wrote |
| `workflow.create po-approval` | `src/purchasing/start.ts` | A purchase order's approval run starting |

Open **Observability → Traces**, filter on `mcp.tool = <tool>` or `stockroom.org = <orgId>`, and open one trace. A slow call is usually a long `postgres.transaction` (a missing index, or a cold Hyperdrive connection).

## 3. Metrics

**Workers & Pages → learn-mcp-step-21 → Metrics** shows requests, errors, CPU time and duration. **Workflows → learn-mcp-step-21-po-approval** shows each purchase order's run: the step it is waiting on (a decision or the delivery), and any step that failed and its retries. A run's id is in the order's `workflow_id` column.

## When something breaks

| Symptom | Look first at |
| --- | --- |
| A client says "tool failed" | Logs: `outcome = error` for that `tool`, then its trace |
| Everything returns 401 | `/.well-known/oauth-protected-resource/mcp` and the token's scopes; the `BETTER_AUTH_SECRET` secret |
| One company sees errors, others don't | Logs filtered by `org`, then that company's plan (`get_my_plan`): a used-up allowance refuses calls |
| An approved order never shows as sent | The order's Workflow run: which step, its retries, and whether the approver was still a manager (the order's `reason` says so) |
| A plan didn't change after paying | `stripe_webhook_refused` / `stripe_webhook_ignored` lines, and the event in the Stripe Dashboard (test mode) |
| Slow answers | Traces: compare `postgres.transaction` with the whole `mcp.tool` span |

## What is never logged

Tool arguments, row values, supplier names, notes, email addresses, tokens, secrets and error messages (they can carry row values): only error class names and Postgres error codes. `test/hardening.test.ts` checks this.

**Sampling:** 100% is fine at bootcamp traffic and inside the free plan's limits. Lower `head_sampling_rate` when traffic grows.
