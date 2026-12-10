Live MCP URL: https://learn-mcp-step-14.learn-mcp-steps-11-15.workers.dev/mcp

> **Redeployed on 2026-12-10 to a third Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-14.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to another free account, with its own D1 sign-in database, settings KV namespace, Hyperdrive configs and queues on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-14`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-14` (project `learn-mcp-step14`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-14-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 14 notes: long-running work with MCP Tasks

`generate_sales_report` runs step 13's sales-report Workflow as an **MCP task** (extension `io.modelcontextprotocol/tasks`, 2026-07-28). One report is one Workflow instance, and **the task id is the report id**, which is also the Workflow instance id. So a task handle maps to exactly one run and one `sales_reports` row.

**Client support (checked December 2026 on the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)):** neither Claude (web, Desktop) nor ChatGPT is listed as supporting Tasks yet. In both, `generate_sales_report` therefore works as an ordinary tool, and the step 13 tools (`start_sales_report`, `get_report_status`, `approve_report`) stay as the fallback.

## How it works

### Negotiation

- **What the server advertises:** `extensions["io.modelcontextprotocol/tasks"]`.
- **What a client declares:** the same extension, per request, in `_meta["io.modelcontextprotocol/clientCapabilities"]`.
  - **A tools/call that declares it** gets back a task handle straight away:
    - `resultType: "task"`, plus `taskId`, `status`, `statusMessage`, `ttlMs` (7 days) and `pollIntervalMs` (3000).
    - Text content as well, for hosts that show it.
  - **A tools/call that doesn't declare it** gets an ordinary result with the `report_id`, and the model follows up with `get_report_status`.
  - **`tasks/*` without it:** the SDK refuses these before our handler runs (HTTP 400, `-32021 Missing required client capability`). `requireTasks()` in our handler is a second lock.

### Lifecycle mapping (`src/tasks/report-tasks.ts`)

| Report stage (Neon) | Task status | Task carries |
| --- | --- | --- |
| queued, reading, computing | `working` | `statusMessage` = the Workflow's progress line ("Read 300 orders so far (page 3)") |
| needs_confirmation | `input_required` | `inputRequests["confirm-size"]`: an `elicitation/create` form stating the years and the order count, asking for `confirm` (boolean) |
| waiting_for_approval, published | `completed` | `result` = the saved report (text, plus `structuredContent` with the summary) |
| refused, expired, failed | `completed` with `isError: true` | the reason, so the model can explain it |
| cancelled | `cancelled` | why it was cancelled |

The status is always read from the `sales_reports` row, which the Workflow updates at every step. So `tasks/get` is one indexed query under row-level security; it never asks the Workflow engine.

### Methods

- **`tasks/get`:** returns the task, with the result inline once it is complete.
- **`tasks/update`:** takes the `inputResponses`.
  - It sends the Workflow a `confirm` event, `{ userId, confirm }`.
  - The SDK lifts `inputResponses` out of the params into `ctx.mcpReq.inputResponses`, so the handler reads it from there.
- **`tasks/cancel`:** calls `instance.terminate()` on the Workflow run and marks the report `cancelled`.

### Reports of more than one year (`to_year`)

- **Before reading any orders:** the Workflow counts the orders in the range, sets `needs_confirmation` with that size, and waits on `step.waitForEvent("confirm", 1 day)`.
- **When the answer arrives:** the step "check the answer" continues only if all of these hold:
  - the answer names the same user who started the report;
  - that user is still a member of the company, re-checked in D1 when the answer arrives;
  - they said yes.
- **Otherwise:** the report is `cancelled`, with the reason.
- **No answer within a day:** the report is `expired`.
- **Clients without Tasks** can't show this confirmation, so they are refused a multi-year report with a clear message, and they can ask for each year on its own.

## Tenant isolation

- **Lookup:** every `tasks/*` call finds the task with `readReport(caller, id, ownOnly = true)`. This runs under row-level security (it is the company's row) and also filters on `started_by` (it is your task).
- **Another company, a colleague, or a made-up id:** all of them get the same `-32602 Failed to retrieve task: Task not found`. Nothing tells them that the id exists.
- **Background work:** the Workflow's params still carry the tenant envelope from step 13, and every step re-checks membership.

## Tests

`npm test`: 228 tests in 22 files, all passing. New file `test/tasks.test.ts` (8 tests):

- **A client that declares Tasks:** gets a task handle at once, and its `tasks/get` result matches the database's order count. Step 13's `get_report_status` sees the same report.
- **A client without Tasks:** gets an ordinary result, and a multi-year report is refused.
- **`tasks/get` without the capability:** HTTP 400 and `-32021`.
- **A multi-year report:**
  - goes `input_required`, with an elicitation form that states the size;
  - with `tasks/update` confirming it, it completes with 24 months;
  - when the user declines, it is `cancelled`.
- **Dedicated tier:**
  - a starter removed while the report waited means it is `cancelled` ("no longer a member");
  - an answer naming someone else means it is `cancelled`.
- **Cancellation:** `tasks/cancel` terminates the Workflow run, and the task reads `cancelled`.
- **Tenant isolation:**
  - another company (shared and dedicated) and a colleague in the same company each get "Task not found" from `tasks/get`, `tasks/update` and `tasks/cancel`;
  - a made-up id gets the same answer;
  - Alice's run is untouched.

Other updates: the tool contract (18 sales tools; `generate_sales_report` is not read-only, destructive, idempotent or open-world), the tool count (29), the widget links, and the cross-tenant resources list (4 `ui://` pages).

## TaskStatus widget

`ui://stockroom/task-status.html` is linked to `generate_sales_report`.

- **While it runs:** it polls `get_report_status` every 3 seconds and shows the steps (queued, reading, computing, then waiting for approval), the progress line, and a note when the report needs confirmation.
- **When it ends:** it shows the finished report (orders, revenue and months), or the reason it stopped.

## Setup (how to rebuild this step)

1. **Copy:** step 13's code. New D1 `learn-mcp-step-14-auth` (auth migrations applied), KV `learn-mcp-step-14-settings`, and queues `learn-mcp-step-14-order-imports` and `-dlq`.
2. **Neon (a new project):** the `step5` Neon project reached the free plan's 10-branch limit, and every old branch has children, so Neon won't delete any of them. With my approval, steps 14 and 15 use a **new Neon project, `learn-mcp-step14`** (same region and Postgres 18), whose default branch is `step-14`.
   - Created the `stockroom_enterprise` database in it.
   - Ran all migrations, 0001 to 0015 (`npm run db:migrate -- --all --target=prod`).
   - Then `npm run db:connector -- --all --target=prod`, which created the two Hyperdrive configs (caching off).
   - Then `npm run embed -- --products --all --target=prod`.
   - The owner strings are in the git-ignored `.env.owner`.
   - Because this project started empty, orders added while testing earlier steps aren't here. Sign in and run `npm run db:seed -- <company-id> --target=prod` to give your company sample data.
3. **Account limits:** to fit under the Hyperdrive limit, step 9 was retired: its Worker, D1 and both Hyperdrive configs were deleted, and the D1 was exported first to a backup folder outside the repo. Its code, tags and Neon branch are unchanged.
4. **Deploy:** `npm run deploy`, then `npx wrangler secret put BETTER_AUTH_SECRET`.

## Test plan per client

| | Claude (web, Desktop) | ChatGPT |
| --- | --- | --- |
| **Start** | "Generate our 2026 sales report." A `report_id` comes back with the TaskStatus card. | the same |
| **Watch** | The card updates by itself; or ask "Is the report ready?" (`get_report_status`). | the same |
| **Retrieve** | Once the stage is `waiting_for_approval`, the card shows the report. "Approve it" (as an admin) publishes it. | the same |
| **Multi-year** | "Report on 2025 to 2026": refused with a clear message, because the client lacks Tasks. Ask for each year on its own. | the same |
| **Cancel** | Not available without Tasks. Tested in `test/tasks.test.ts`, and with the MCP Inspector by sending `tasks/cancel` with the capability declared. | the same |

## Screenshots

`claude.png` retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 7 Dec 2026.

- `claude.png`: Claude running `generate_sales_report` for 2026 and checking it until it was waiting for admin approval, with an executive summary (revenue, orders, units, best month, top product, top customer) and the report id.
- `chatgpt.png`: ChatGPT generating the 2026 sales report: generated and awaiting admin approval, with total revenue, total orders and revenue by month.

Neither Claude nor ChatGPT supports the Tasks extension yet (see "Client support" at the top), so in both the tool gave an ordinary result with the report id, and the model checked the status with `get_report_status`.

## Reflection

- What I learned: A task lets a client start long work and check on it later, using standard methods (get, update, cancel). My task status always comes from the report's row in Neon, which the Workflow updates at each step.
- What was hard and how I got past it: Claude and ChatGPT don't support Tasks yet, so I had to make the same tool work both ways: a task handle for a client that asks for one, and an ordinary result for the others. My tests check both.
- What I will learn next on my own: I want to keep checking the client support list, and try the full task flow (with the confirmation question) in a client once one supports it.
