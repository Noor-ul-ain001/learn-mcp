# Step 13 Notes: Cloudflare Workflows

**Live MCP URL:** https://learn-mcp-step-13.awaismudasir10.workers.dev/mcp

## How I set it up

| Piece | What it is |
|---|---|
| Worker | `learn-mcp-step-13` |
| Workflow | `learn-mcp-step-13-sales-report`, with the class `SalesReportWorkflow` and the binding `SALES_REPORT` (the bootcamp's `generate_sales_report`) |
| Queues | Its own queues, `order-imports-step-13` and `order-imports-step-13-dlq`, because a queue has only one consumer and step 12 already consumes `order-imports` |
| Neon | Shares step 10's `step-10` branch and Hyperdrive configs, like steps 11 and 12, because of my account limits. Migration `0013_sales_reports.sql` only adds a new table. I applied it on `step-10` (live) and `step-10-dev` (local and tests), in both tenant databases |
| Auth | The shared step 4 D1, with the same `BETTER_AUTH_SECRET`, which I set again from `.dev.vars` after deploying |

## The Workflow's steps, and why each one is safe to retry

| Step | What it does | Why a retry is safe |
|---|---|---|
| `find company database` | Looks up the company's tier (shared or enterprise database) | It only reads |
| `check starter` | Checks again in D1 that the person who started it is still a member, and if not, ends the run as **refused** | It only reads |
| `read orders page N` | Reads the year's orders 500 at a time (keyset on `order_id`), returns that page's totals, and records "reading orders (page N)" as the current step | It is a SELECT, plus writing the same step label again |
| `compute totals` | Combines the pages into revenue and orders by month, the top 5 products and the top 5 customers | It is pure calculation with no database |
| `re-check starter` | Repeats the membership check right before writing | It only reads |
| `save report` | Writes the summary to `sales_reports` and sets the status to `awaiting_approval` | Writing the same values again changes nothing |
| `wait for approval` | `step.waitForEvent("approval", 7 days)`. The instance sleeps and uses no CPU while it waits, and Cloudflare wakes it when the event arrives or the time runs out, in which case the run ends as **expired** | Nothing is written |
| `re-check approver and starter` | Right before publishing, checks that the approver is **still an admin** and the starter is **still a member**, and if not, ends the run as **refused** | It only reads |
| `publish` | Sets the status to `published` and records the approver and `published_at`, keeping the first time | `COALESCE(published_at, now())` keeps the first time |

Each database step retries 3 times with an exponential backoff that starts at 5 seconds, and has a 1 minute timeout. If a step still fails, the report is marked **failed** with a reason and the run ends with an error. Steps that already finished are never run again, because after a crash Cloudflare replays their saved results.

## My tools

**`start_sales_report`** is a write tool. It records the report for the signed in user's company, then creates the Workflow instance with the step 7 tenant envelope as its parameters, and returns the report ID straight away.

**`get_report_status`** is read only. It gives the status, the current step, any reason or job error and, once the report is built, the totals. It reads the company's own row first under row level security, so another company's run is "not found" and its Workflow is never touched. User IDs are only ever shown as "you" or "someone else in your company".

**`approve_report`** is for admins only. It checks that the report belongs to the company and is waiting for approval, then sends the `approval` event to that run. The Workflow checks the approver's role again when it publishes.

## What my tests prove

`npm run typecheck` passes, and `npm test` passes 170 tests in 12 files, with 23 passing in the app layer data matrix. My new `test/reports.test.ts` covers the totals, a full run through the tools (start, build, approve, publish and approving twice), another company being unable to see or approve a run, a member being unable to approve, a **failed step being retried** (`mockStepError`), an approval that never comes (`forceEventTimeout` leads to expired), a **demoted approver** being refused at publish time, and a **removed starter** being refused before any data is read.

## Prompts I use in Claude

1. "Start the 2026 year-end sales report."
2. "Check on the report." which I repeat until it says it is waiting for approval, and then I read the totals.
3. "The totals look right. Approve and publish it." and then "Is it published now?"

The runs appear in the Cloudflare dashboard under **Workers & Pages → Workflows → learn-mcp-step-13-sales-report**, with each instance's steps, retries, outputs and the wait for the event. To see a retry happen live, I can temporarily throw an error in `read orders page 1` (or point `HYPERDRIVE` at a wrong host), start a report and watch the step's attempts in the instance view. My test suite does the same thing with `mockStepError`.

## A note on an earlier attempt

A `learn-mcp-step-13` Worker and the `order-imports-step-13` queue already existed from an earlier attempt on 26 November 2026. This deploy replaced that Worker under the same name and reused that queue.

## My screenshots

`claude.png` shows the 2026 report in Claude: started, checked until it was waiting for approval (283 orders and PKR 1,870,840, January to November), the totals by month and top products, and then approved and published. I skipped the ChatGPT test for now.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
