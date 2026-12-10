Live MCP URL: https://learn-mcp-step-13.learn-mcp-steps-11-15.workers.dev/mcp

> **Redeployed on 2026-12-10 to a third Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-13.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to another free account, with its own D1 sign-in database, settings KV namespace, Hyperdrive configs and queues on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-13`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-13` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-13-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 13 notes: Durable jobs with Cloudflare Workflows

Year-end sales reports are now built by the `generate_sales_report` Workflow: the `SalesReportWorkflow` class, bound as `SALES_REPORT`, with runs named by report id. Three tools drive it:

| Tool | Who | What it does |
| --- | --- | --- |
| `start_sales_report` | any member | Records the report in Neon (`sales_reports`, migration 0014), starts a run with the tenant envelope as its params, and returns the `report_id` at once. |
| `get_report_status` | any member of the company | The stage, the reason if it stopped, and the report once it has been computed. |
| `approve_report` | admins only | Sends the `approve` event to a report waiting for approval. Approving an already published report changes nothing. |

## The steps, and why each is safe to retry

Workflows saves every `step.do()` result. After a crash or a redeploy, a run resumes at the first unfinished step, and finished steps are replayed from their saved results, not run again. Every step also has `retries: { limit: 3, delay: 5 s, backoff: exponential }`. So each step must be safe to run twice:

1. **`check the starter`**: re-reads the starter's current membership in D1 and finds the company's database (shared or dedicated). If the starter has been removed, the report is marked `refused`. It only reads, plus one UPDATE to a fixed stage.
2. **`read orders page N`**: one step per 100 orders, with keyset paging on `order_id`, so a page never shifts when new orders are added. Each step saves only that page's partial totals (a few KB), not the rows. It only reads.
3. **`compute the totals`**: merges the pages. A pure function: the same pages give the same report.
4. **`save the report`**: an UPDATE of the report's row to `waiting_for_approval` plus the summary. Writing the same values twice leaves the same row.
5. **`wait for approval`**: `step.waitForEvent("approve", timeout 7 days)`.
   - While it waits, the run uses no CPU and costs nothing. Workflows keeps its state and wakes it when the event arrives or the timeout passes.
   - On a timeout, **`mark expired`** sets the stage to `expired`.
6. **`publish`**: re-checks right before publishing that the **approver is still an admin** and the **starter is still a member**. If either has lost the right, the report is marked `refused` with a clear reason. Otherwise it is `published`.

- **A failed step:** if a step fails every retry, **`mark failed`** records `failed` with a reason, and the run ends as errored.
- **Final stages:** `setStage()` never moves a report out of a final stage (`published`, `refused`, `expired`, `failed`), so late or repeated steps can't undo an ending.

## Tenant isolation

- **The run's params:** `{ tenant: { orgId, userId, requestId }, reportId, year }`, checked with Zod when the run starts. There is no role in them; rights are always read from D1.
- **The database:** every step's queries go through `withTenant()`, so row-level security applies and the company is set per transaction.
- **The tools:** the status and approval tools look the report up under row-level security before touching a run. Another company's report id is "No report … was found in your company", for both `get_report_status` and `approve_report`.

## Tests

`npm test`: 220 tests in 21 files, all passing. New file `test/reports.test.ts`, which uses the Workflow test helpers (`introspectWorkflow`):
- **Full run:** at least two page steps, a summary that matches the database exactly (orders, revenue, 12 months), then approval and publish. Approving again changes nothing.
- **Access:** a member can see the report but gets 403 from `approve_report`. Another company (shared and dedicated) gets "No report" from both tools.
- **Demoted approver:** an approver demoted before the publish step means the report is `refused` ("no longer an admin").
- **Removed starter (dedicated tier):** a starter removed while the report waited means it is `refused` ("no longer a member").
- **Retries and timeout:** `read orders page 1` fails twice and succeeds on the third try. An approval that never comes (the timeout forced) means the report is `expired`.
- **A step failing every retry:** the report is `failed` and the run is `errored`.
- A year in the future is refused.

## Setup (how to rebuild this step)

1. **Copy:** step 12's code. New D1 `learn-mcp-step-13-auth`, KV `learn-mcp-step-13-settings`, and queues `learn-mcp-step-13-order-imports` and `-dlq` (step 12's import code came along).
2. **Neon:** branch `step-13` from `step-12`. Then `npm run db:migrate -- --all --target=prod` (0014) and `npm run db:connector -- --all --target=prod`.
3. **Deploy:** `npm run deploy` (which creates the `learn-mcp-step-13-sales-report` Workflow), then `npx wrangler secret put BETTER_AUTH_SECRET`.
4. **Account limits:** to fit under the Hyperdrive limit, step 8 was retired (Worker, D1 and Hyperdrive deleted; the D1 was exported first to a backup folder outside the repo). Its code, tags and Neon branch are unchanged.

**Watching runs:** Cloudflare dashboard → **Compute** → **Workflows** → `learn-mcp-step-13-sales-report` lists every run with its status, each step's output, retries and errors, and the wait for approval. The same is available from `npx wrangler workflows instances list learn-mcp-step-13-sales-report` and `… instances describe <report_id>`.

**Seeing a retry for yourself:** the unit test fails `read orders page 1` on purpose. In production, a temporary error shows as extra attempts on a step in the dashboard. To force one, set the `HYPERDRIVE` binding to a wrong id in a throwaway deploy, start a report, watch the attempts, then fix it.

## Prompts to try (Claude and ChatGPT)

1. "Build our 2026 year-end sales report." Then: "Is it ready yet?" Ask until the stage is `waiting_for_approval`, and read the summary.
2. As an admin: "Approve that report." Then: "Is it published?"
3. As a member: "Approve the report." It should be refused (403).

## Screenshots

Claude screenshots retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 7 Dec 2026.

- `claude-report-chart.png`: the 2026 year-end report started, with the sales widget showing revenue by month.
- `claude.png`: the report checked until it was waiting for approval, with its totals (1,798,680.00 from 279 orders), best month, top product and top customer.
- `claude-approved.png`: the report approved by the admin and its status checked again: published.
- `chatgpt.png`: ChatGPT starting the report job and showing it finished and awaiting admin approval, with the steps it completed.

## Reflection

- What I learned: A Workflow runs one long job in steps. Each finished step is saved, so after a crash the job goes on from where it stopped. It can also wait for days for an approval without costing anything.
- What was hard and how I got past it: The person who approves may lose their admin role while the report waits. So right before publishing, the Workflow checks again that the approver is still an admin and the starter is still a member. If not, the report is refused with a clear reason. I tested both cases.
- What I will learn next on my own: I want to learn how to change a Workflow's steps safely while some runs are still waiting, so an update doesn't break them.
