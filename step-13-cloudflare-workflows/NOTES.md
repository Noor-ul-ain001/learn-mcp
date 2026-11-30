# Step 13 Notes: Cloudflare Workflows

**Live MCP URL:** https://learn-mcp-step-13.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Worker | `learn-mcp-step-13` |
| Workflow | `learn-mcp-step-13-sales-report`, class `SalesReportWorkflow`, binding `SALES_REPORT` (the bootcamp's `generate_sales_report`) |
| Queues | Own queues `order-imports-step-13` and `order-imports-step-13-dlq` (a queue has only one consumer, and step 12 consumes `order-imports`) |
| Neon | Shares step 10's `step-10` branch and Hyperdrive configs, like steps 11 and 12 (account limits). Migration `0013_sales_reports.sql` adds only a new table. Applied on `step-10` (live) and `step-10-dev` (local and tests), both tenant databases |
| Auth | Shared step 4 D1, same `BETTER_AUTH_SECRET` (re-set from `.dev.vars` after deploy) |

## The Workflow's steps (and why each is safe to retry)

| Step | What it does | Why a retry is safe |
|---|---|---|
| `find company database` | Looks up the company's tier (shared or enterprise database) | Read only |
| `check starter` | Re-checks in D1 that the starter is still a member; if not, the run ends as **refused** | Read only |
| `read orders page N` | Reads the year's orders 500 at a time (keyset on `order_id`) and returns that page's totals; also records "reading orders (page N)" as the current step | A SELECT, plus writing the same step label again |
| `compute totals` | Combines the pages: revenue and orders by month, top 5 products, top 5 customers | Pure calculation, no database |
| `re-check starter` | The same membership check again, right before writing | Read only |
| `save report` | Writes the summary to `sales_reports` and sets the status to `awaiting_approval` | Writing the same values again changes nothing |
| `wait for approval` | `step.waitForEvent("approval", 7 days)`. The instance sleeps and uses no CPU while it waits; Cloudflare wakes it when the event arrives or the timeout passes (the run then ends as **expired**) | Nothing is written |
| `re-check approver and starter` | Right before publishing: is the approver **still an admin**, and is the starter **still a member**? If not, the run ends as **refused** | Read only |
| `publish` | Status `published`, approver and `published_at` (kept from the first time) | `COALESCE(published_at, now())` keeps the first time |

Each database step retries 3 times with an exponential backoff starting at 5 seconds and a 1-minute timeout. If a step still fails, the report is marked **failed** with a reason and the run ends as errored. Completed steps are never re-run: after a crash, Cloudflare replays their saved results.

## Tools

- **`start_sales_report`** (write): records the report for the signed-in user's company, then creates the Workflow instance with the step 7 tenant envelope as its params. It returns the report ID right away.
- **`get_report_status`** (read-only): status, current step, reason or job error, and once built, the totals. It reads the company's own row first (row-level security), so another company's run is "not found" and its Workflow is never touched. User IDs are shown only as "you" or "someone else in your company".
- **`approve_report`** (admin only): checks that the report is in the company and awaiting approval, then sends the `approval` event to that run. The Workflow re-checks the approver's role at publish time.

## Tests

- `npm run typecheck`: passes
- `npm test`: 170 passed (12 files), app-layer data matrix 23 passed. The new `test/reports.test.ts` covers the totals, a full run through the tools (start, build, approve, publish, approving twice), another company unable to see or approve a run, a member unable to approve, a **failed step retried** (`mockStepError`), an approval that never comes (`forceEventTimeout` → expired), a **demoted approver** refused at publish time, and a **removed starter** refused before any data is read.

## Prompts to try in Claude

1. "Start the 2026 year-end sales report."
2. "Check on the report." (repeat until it says it is waiting for approval, then read the totals)
3. "The totals look right. Approve and publish it." then "Is it published now?"

The runs appear in the Cloudflare dashboard under **Workers & Pages → Workflows → learn-mcp-step-13-sales-report**, with each instance's steps, retries, outputs and the wait for the event. To see a retry live, temporarily throw an error in `read orders page 1` (or point `HYPERDRIVE` at a wrong host), start a report, and watch the step's attempts in the instance view. The test suite does the same with `mockStepError`.

## Note

A `learn-mcp-step-13` Worker and the `order-imports-step-13` queue already existed from an earlier attempt (2026-11-26). This deploy replaced that Worker under the same name and reused that queue.

## Screenshots

- `claude.png`: in Claude, the 2026 report started, checked until it was awaiting approval (283 orders, PKR 1,870,840, January to November), totals by month and top products, then approved and published
- ChatGPT test skipped for now
