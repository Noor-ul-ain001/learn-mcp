# Step 14 Notes: Long-Running Work with Tasks

**Live MCP URL:** https://learn-mcp-step-14.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Worker | `learn-mcp-step-14` |
| Workflow | `learn-mcp-step-14-sales-report` (`SalesReportWorkflow`, binding `SALES_REPORT`), the step 13 Workflow extended |
| Queues | Own `order-imports-step-14` and `order-imports-step-14-dlq` |
| Neon | Shares the `step-10` branch, like steps 11 to 13 (account limits). Migration `0014_report_tasks.sql` adds nullable `from_date`, `to_date` and `confirm_message`, and two statuses (`awaiting_confirmation`, `cancelled`). Nullable on purpose: step 13 shares the table and doesn't write them |
| Auth | Shared step 4 D1, same `BETTER_AUTH_SECRET` |

## How the Workflow becomes an MCP task

The Tasks extension (`io.modelcontextprotocol/tasks`, spec 2026-07-28) is declared in `server/discover`. **Task ID = Workflow instance ID = report ID** (a random UUID).

| Call | What happens |
|---|---|
| `tools/call generate_sales_report {from, to}` with the extension in the request's client capabilities | Records the report, creates the Workflow instance, and only then returns a `CreateTaskResult` (`resultType: "task"`, `status: "working"`, `ttlMs`, `pollIntervalMs`). Bad input or a rate limit returns an ordinary tool error, not a task |
| The same call **without** the extension | A plain tool result with the report ID (the fallback). `start_sales_report` and `get_report_status` keep working too |
| `tasks/get` | Maps the report to a task: `running` → `working` (the current step is the `statusMessage`); `awaiting_confirmation` → `input_required` with an elicitation form; built or stopped → `completed` with the `CallToolResult` (the same text and structured content as `get_report_status`, `isError: true` for refused, expired or failed); `cancelled` → `cancelled` |
| `tasks/update` | The answer to the size form. Only the user who started the task may answer (`-32602` for anyone else). Keys that weren't asked for are ignored, as the spec says. The answer goes to the Workflow as a `confirm-size` event |
| `tasks/cancel` | Terminates the Workflow instance and marks the report `cancelled` |

Every `tasks/*` call looks the task up in the caller's company first (row-level security). A task ID from another company, an unknown ID and a malformed one all get the same `-32602 Task not found`. A client that didn't declare the extension gets `-32021`.

**Why it's handled before the SDK:** MCP SDK v2.4 validates every `tools/call` result as a `CallToolResult`, so a `resultType: "task"` result can't pass through it. `src/tasks.ts` answers these few methods in the `/mcp` handler after the token and tenant checks, and everything else still goes to the SDK.

**Size confirmation:** a range longer than 366 days moves the task to `input_required`, with a form stating the size (for example "1065 days ... and 283 orders"). The Workflow waits with `step.waitForEvent` for up to 1 day. Then it checks that the answer came from the same company and user, and re-checks in D1 that the user is still a member. A "no", a timeout or a removed user ends the task `cancelled`, with the reason.

**TaskStatus widget:** `generate_sales_report` and `get_report_status` show progress with a spinner. While the job runs, the widget polls `get_report_status` every 3 seconds, then shows the totals by month and the top products and customers.

## Tests

- `npm run typecheck`: passes
- `npm test`: 180 passed (13 files), app-layer data matrix 23 passed. The new `test/tasks.test.ts` covers `server/discover` listing the extension; a plain result and `-32021` without it; tool errors staying tool errors; a task from start to completed result (no user IDs in it); the size form accepted by the starter, refused for a colleague, with unknown keys ignored; a declined answer → cancelled; a starter removed while waiting → cancelled with a reason; `tasks/cancel` → the Workflow instance is `terminated`; and another company's task ID refused by `tasks/get`, `tasks/update` and `tasks/cancel` while the task stays untouched.

## Test plan per client

- **Claude** (Tasks generally available on Pro, Max and Ultra since 24 November 2026): "Generate a sales report from 2026-01-01 to today", then watch it finish. "Generate a sales report from 2024-01-01 to today" asks to confirm the size first. Cancel one while it waits.
- **ChatGPT** (no Tasks in the client matrix yet): the same prompts use the fallback, a plain result plus `get_report_status` and the widget.
- **MCP Inspector**: send `tools/call` with `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"] = {}`, then `tasks/get`, `tasks/update` and `tasks/cancel` with the task ID.

## Note

A `learn-mcp-step-14` Worker, its Workflow and the `order-imports-step-14` queue already existed from an earlier attempt (2026-11-26). This deploy replaced them under the same names.

## Screenshots

- `claude.png`: claude.ai (2026-12-01), `generate_sales_report` for 2026-01-01 to 2026-11-30 run as a task. The TaskStatus widget shows the built report (PKR 1,870,840 across 283 orders, by month) waiting for admin approval
- `claude-summary.png`: Claude's executive summary from the finished task (total, strongest and weakest month, top products)
- ChatGPT: not tested (Claude only, by choice)
