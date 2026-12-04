# Step 14 Notes: Long Running Work with Tasks

**Live MCP URL:** https://learn-mcp-step-14.awaismudasir10.workers.dev/mcp

## How I set it up

| Piece | What it is |
|---|---|
| Worker | `learn-mcp-step-14` |
| Workflow | `learn-mcp-step-14-sales-report` (`SalesReportWorkflow`, binding `SALES_REPORT`), which is my step 13 Workflow extended |
| Queues | Its own `order-imports-step-14` and `order-imports-step-14-dlq` |
| Neon | Shares the `step-10` branch, like steps 11 to 13, because of my account limits. Migration `0014_report_tasks.sql` adds the nullable columns `from_date`, `to_date` and `confirm_message`, and two statuses (`awaiting_confirmation` and `cancelled`). I made them nullable on purpose, because step 13 shares the table and does not write them |
| Auth | The shared step 4 D1, with the same `BETTER_AUTH_SECRET` |

## How the Workflow becomes an MCP task

I declare the Tasks extension (`io.modelcontextprotocol/tasks`, spec 2026-07-28) in `server/discover`. The **task ID is the same as the Workflow instance ID and the report ID**, a random UUID.

| Call | What happens |
|---|---|
| `tools/call generate_sales_report {from, to}` with the extension in the request's client capabilities | It records the report, creates the Workflow instance, and only then returns a `CreateTaskResult` (`resultType: "task"`, `status: "working"`, `ttlMs`, `pollIntervalMs`). Bad input or a rate limit returns an ordinary tool error, not a task |
| The same call **without** the extension | A plain tool result with the report ID, as the fallback. `start_sales_report` and `get_report_status` keep working too |
| `tasks/get` | Maps the report to a task. `running` becomes `working`, with the current step as the `statusMessage`. `awaiting_confirmation` becomes `input_required` with an elicitation form. A built or stopped report becomes `completed` with the `CallToolResult` (the same text and structured content as `get_report_status`, with `isError: true` for refused, expired or failed). `cancelled` stays `cancelled` |
| `tasks/update` | The answer to the size form. Only the user who started the task may answer, and anyone else gets `-32602`. Keys that were not asked for are ignored, as the spec says. The answer goes to the Workflow as a `confirm-size` event |
| `tasks/cancel` | Ends the Workflow instance and marks the report `cancelled` |

Every `tasks/*` call looks up the task in the caller's company first, under row level security. A task ID from another company, an unknown ID and a malformed one all get the same `-32602 Task not found`. A client that did not declare the extension gets `-32021`.

**Why I handle these before the SDK.** MCP SDK v2.4 validates every `tools/call` result as a `CallToolResult`, so a result with `resultType: "task"` cannot get through it. `src/tasks.ts` answers these few methods in the `/mcp` handler after the token and tenant checks, and everything else still goes to the SDK.

**Size confirmation.** A range longer than 366 days moves the task to `input_required`, with a form that states the size (for example "1065 days ... and 283 orders"). The Workflow waits with `step.waitForEvent` for up to 1 day. Then it checks that the answer came from the same company and user, and checks again in D1 that the user is still a member. A "no", a timeout or a removed user ends the task as `cancelled`, with the reason.

**The TaskStatus widget.** `generate_sales_report` and `get_report_status` show progress with a spinner. While the job runs, the widget asks `get_report_status` every 3 seconds, and then shows the totals by month and the top products and customers.

## What my tests prove

`npm run typecheck` passes, and `npm test` passes 180 tests in 13 files, with 23 passing in the app layer data matrix. My new `test/tasks.test.ts` shows that `server/discover` lists the extension, that a client without it gets a plain result and `-32021`, and that tool errors stay tool errors. It runs a task from start to a completed result that contains no user IDs. It checks that the size form is accepted from the starter, refused from a colleague, and ignores unknown keys. A declined answer leads to cancelled, a starter removed while waiting leads to cancelled with a reason, and `tasks/cancel` leaves the Workflow instance `terminated`. Finally, another company's task ID is refused by `tasks/get`, `tasks/update` and `tasks/cancel`, and the task stays untouched.

## My test plan for each client

**Claude** (Tasks generally available on Pro, Max and Ultra since 24 November 2026): I ask "Generate a sales report from 2026-01-01 to today" and watch it finish. "Generate a sales report from 2024-01-01 to today" asks me to confirm the size first. I also cancel one while it waits.

**ChatGPT** (no Tasks in the client matrix yet): the same prompts use the fallback, a plain result plus `get_report_status` and the widget.

**MCP Inspector:** I send `tools/call` with `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"] = {}`, then `tasks/get`, `tasks/update` and `tasks/cancel` with the task ID.

## A note on an earlier attempt

A `learn-mcp-step-14` Worker, its Workflow and the `order-imports-step-14` queue already existed from an earlier attempt on 26 November 2026. This deploy replaced them under the same names.

## My screenshots

`claude.png` is from claude.ai on 1 December 2026. It shows `generate_sales_report` for 2026-01-01 to 2026-11-30 running as a task, with the TaskStatus widget showing the built report (PKR 1,870,840 across 283 orders, by month) waiting for admin approval. `claude-summary.png` shows Claude's executive summary from the finished task, with the total, the strongest and weakest months and the top products. I chose to test only in Claude, so there is no ChatGPT screenshot.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
