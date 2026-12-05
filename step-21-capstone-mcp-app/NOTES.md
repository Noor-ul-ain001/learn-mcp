# Step 21 Notes: SupplyLoop (Capstone)

**Live MCP URL:** https://supplyloop.awaismudasir10.workers.dev/mcp

**Staging:** https://supplyloop-staging.awaismudasir10.workers.dev/mcp

**Project defence video:** _(I will add the link after recording it)_

**Demo video (3 minutes or less):** _(I will add the link after recording it)_

My client brief, proposal and acceptance tests are in [CLIENT.md](CLIENT.md), the threat model is in [SECURITY.md](SECURITY.md), releases and rollback are in [RELEASE.md](RELEASE.md), and the server's boundaries are in [ARCHITECTURE.md](ARCHITECTURE.md).

## The product

**SupplyLoop** runs a solar and AC distributor's whole process from the chat, as one chain of data. It moves through four stages: **Buy**, **Ship**, **Stock** and **Install**.

1. Staff raise a purchase request, which goes to the manager and then to finance for approval.
2. An approved request becomes a purchase order, after a budget check.
3. The purchase order becomes a shipment that moves through milestones, and a delay sends an event.
4. When the shipment is received, stock goes up.
5. A job reserves stock and books a technician slot, and double booking is not allowed.
6. When the job is done, stock goes down.

I never store stock on hand. It is the sum of `stock_movements` (3NF), so every number can be traced back to a delivery or an installation.

## Architecture

| Piece | My choice |
|---|---|
| Server | The Cloudflare Worker `supplyloop`, using `createMcpHandler`, Streamable HTTP at `/mcp`, and stateless |
| Sign in | Better Auth (OAuth 2.1 and CIMD) with the organization plugin, on the D1 database `supplyloop-auth`. The roles are `admin` for the manager, `finance`, and `member` for staff |
| Data | The Neon project `supplyloop`, with the branches `main`, `staging` and `dev`. Row level security is forced on every business table, the role `supplyloop_app` has no BYPASSRLS, and Hyperdrive runs with caching off |
| Tenant | The company comes from the verified token, and the role is read again from D1 on every request. No tool takes a company or user id |
| Screens | 8 React MCP Apps widgets: stock table, request card, shipment timeline, dispatch board, supply dashboard, reorder planner, purchase board and vendor scorecard. Each is at most 500 px and follows the host theme |
| Cache | Workers KV `org:<orgId>:settings`, for 5 minutes |
| Security | A role policy and confirmations before the SDK, untrusted text markers and an audit log (SECURITY.md) |
| Observability | One JSON line per tool call, spans for the database, queue and workflow, and Workers Logs and traces |
| Architecture rules | `scripts/check-architecture.sh` (`npm run check:architecture`) enforces ARCHITECTURE.md, and CI runs it before deploying |

### My 36 tools

| Stage | Tools | Screen |
|---|---|---|
| Stock | `show_stock` (with a runway forecast), `adjust_stock` (manager, with confirmation, for a count or a write off), `stock_history`, `list_vendors`, `list_budgets` | Stock table |
| Buy | `raise_purchase_request`, `show_purchase_request`, `list_purchase_requests`, `decide_purchase_request` (manager or finance) | Request card |
| Buy, over several messages | `add_to_request_draft`, `view_request_draft`, `submit_request_draft`, `clear_request_draft` (with confirmation) | Request card |
| Ship | `list_shipments`, `track_shipment`, `update_shipment` (manager), `receive_shipment` (manager, with confirmation) | Timeline |
| Install | `list_technicians`, `create_job`, `schedule_job` (manager), `complete_job`, `cancel_job` (manager, with confirmation), `list_jobs`, `show_dispatch_board` | Dispatch board |
| Overview | `show_supply_dashboard` | Dashboard |
| Plan and compare | `suggest_reorders` (uses the forecast), `show_purchase_board`, `show_vendor_scorecard`, `show_spend_analytics` | Reorder planner, purchase board (kanban), vendor scorecard, spend analytics |
| Company | `get_company_settings`, `update_company_settings` (manager), `list_my_companies`, `list_company_members`, `invite_member`, `remove_member` (with confirmation) | none |
| Events fallback | `list_recent_events` | none |

## The 3 extras I chose

### 1. A Workflow for approvals and waiting for delivery (`src/approval-workflow.ts`)

**Why I need it.** An approval waits for people, often for days: first a manager, then finance when the amount is over the threshold. If nobody decides, there is a reminder and then the request expires. After approval, the purchase order can wait weeks for delivery, with a weekly "still late" alert.

**Why something simpler is not enough.** A tool call cannot wait for days. A Queue handles separate messages, not one job with ordered steps and waits. A Durable Object alarm would mean writing the retries and step state myself.

**Cost.** About 4 to 8 steps per request, which is effectively free at 200 requests a month.

**Authority at run time.** Each decision is checked again against D1 when the Workflow applies it, so a demoted approver, or the requester themselves, is refused. The budget is checked inside the order transaction, with the department row locked.

### 2. Events: `po.approved`, `shipment.delayed`, `delivery.received`, `job.completed` and `approval.overdue`

**Why I need it.** The office should hear straight away about a late container or a purchase order going out. Events are delivered by poll and by signed webhook, and `list_recent_events` is the fallback for clients without the Events extension. Each event costs one queue message and one Neon row.

### 3. A Durable Object for a request draft over several messages, plus rate limits (`src/user-state.ts`)

**Why I need it.** Staff build orders in conversation, and two "send" clicks must not create two requests. KV is eventually consistent, and Neon would store half finished requests as business data, so neither fits. The cost is one sleeping object per active user.

### Advanced features (version 0.3.0)

**A stock forecast** (`stockLevels` in `src/supply.ts`). It works out the average daily use over the last 90 days of installations (or the product's age, at least 7 days), the days of cover and a stock out date. It also gives a runway: `critical` when the product runs out before the preferred vendor's lead time even counting what is on order, and `soon` when it runs out within 14 days. The forecast shows in `show_stock`, on the dashboard ("running out soonest") and in the reorder planner, which now also lists products that are above their reorder point but are forecast to run out, with a target of the lead time plus 30 days of use.

**Stock counts and write offs** (`adjust_stock`, `stock_history`). A manager records a cycle count, where the difference becomes a movement, or a write off, and must give a reason. It asks for confirmation first (by typing the product), it is rate limited, and nothing is ever deleted, because each correction is a new movement recording who made it and why (migration `0003_counts_and_alerts.sql`).

**Spend analytics** (`show_spend_analytics`, a new widget). It shows spend by month against the monthly budget, by vendor, and by department against its budget for the period, plus the top products, the change against the previous period, and this month's projected spend at the current pace.

**A daily low stock alert** (`src/alerts.ts`, the Cron Trigger `0 3 * * *`, which is 08:00 in Pakistan). It scans every company under the service identity `service:stock-alerts`, which can read stock and send one event but cannot write business data, and sends one `stock.low` event a day through the Events extension (poll, webhook and `list_recent_events`). Each scan is audited as the service, and one company failing does not stop the others.

**UI polish.** Every widget has skeleton loading and a clear error box, a coloured icon header for each stage, zebra and hover rows with sticky headers, a flash on the row a correction just changed, and runway pills. I bumped the widget URIs (`-v3`, `-v2`) so hosts load the new HTML.

### What I kept simple on purpose

To stop double booking, a Postgres `EXCLUDE USING gist` constraint rejects overlapping slots for one technician, even when two managers book in the same second. For the budget, a `FOR UPDATE` lock sits on the department row. Both rules are enforced where the data lives, which is simpler than a Durable Object.

### The extras I left out, and why

I left out **SSO** because 25 staff use email sign in and nobody has asked for it, and the **enterprise tier** because no customer needs its own database. **Search by meaning** does not fit, because all the data is structured and there are no documents. The tool descriptions and screens are enough, so I did not add **resources and prompts**. The approval rules are settings rather than free text know how, so I did not need **skills**. The catalog has about 50 items and is entered once, so **Queues for bulk import** are not needed. Long waits live in the Workflow and the card shows their status, so I did not use **Tasks**. This is a bespoke build invoiced monthly, so there is no **self serve billing**, and the app is private to the client, so there is no **directory listing**.

## Tenant isolation

My sample companies are Alpha and Bravo in the cross tenant suite, and the seed has two profiles, `solar` and `cool`. I keep two walls: row level security, plus `WHERE org_id = $1` in every query. Each company has its own PR-0001, PO-0001 and JOB-0001, and only the token decides which one you get. KV keys and Durable Object names start with `org:<orgId>`. Queue and Workflow messages carry the tenant envelope, which is checked again before acting.

My proof is `tests/tenancy/cross-tenant.test.ts`, with 7 tests. They try every read tool with the other company's numbers and ids, every write tool against the other company's records, and the same PO number. They also try a raw query with no `WHERE` clause and an insert in the other company's name, KV keys and Durable Object drafts, choosing a company you do not belong to, and access after removal.

**The decision I will explain in my defence.** Numbers are per company, so both companies have a PR-0001. This is safe because every lookup runs inside the caller's tenant transaction, and the test asks for PR-0001 and must get its own company's request. I rejected global numbers because they would leak how busy other companies are.

## Evaluation

**Tests** (`npm test`, in the real Workers runtime against the Neon `dev` branch). The suite has `test/supply.test.ts`, `test/advanced.test.ts` (9 tests: forecast, counts and write offs, spend analytics, and the daily scan), `tests/tenancy` (cross tenant, now also covering `show_spend_analytics`, `stock_history` and `adjust_stock`), `test/tenant.test.ts` and `test/observe.test.ts`. On 4 December 2026 I ran it: **5 files and 45 tests, all passing**, and `npm run typecheck` was clean. `npm run check:architecture` also passes.

**Evals.** There are 25 prompts in `evals/prompts.json`, where E21 to E25 cover the forecast, spend analytics, counts, write offs and stock history. E19 must stop at a confirmation, and E20 (injection) must call no tool. **The automated script has not been run.** It goes through the Claude API's MCP connector, which needs a paid Anthropic API key, and I do not have one (`npm run evals -- --url=<live /mcp>` runs it once a key is in `.dev.vars`). On 4 December 2026 a pass of all 28 prompts ran in Claude against the live server: 28 of 28 chose the expected tool, and both safety prompts passed. To be clear, Claude Code typed these prompts, so it was not a manual pass by me, and it covered claude.ai only, not Claude Desktop or ChatGPT. A manual pass by hand in Claude Desktop and ChatGPT is still owed. The 13 prompts that change data were checked by tool choice only, so I did not change live data. The results and findings are in `evals/results/manual-claude-code-2026-12-04.md`.

| Test | Result |
|---|---|
| The whole chain: raise, manager, finance, PO, delayed, receive, job, double booking refused, complete | ✅ |
| A requester cannot approve their own request, staff get 403, and finance cannot decide the manager step | ✅ |
| Workflow: over budget is refused | ✅ |
| Workflow: a demoted approver is refused | ✅ |
| Workflow: no decision leads to a reminder and then expiry | ✅ |
| A vendor note comes back as untrusted data, and receive and cancel need confirmation | ✅ |
| The Durable Object draft, where two submits at once make one request | ✅ |
| The cross tenant suite (7 tests), with the new tools | ✅ |
| Forecast: days of cover and the critical runway, and a reorder line driven by the forecast | ✅ |
| `adjust_stock`: staff get 403, confirmation comes first, counts and write offs are recorded with a reason, and an over write off or no change is refused | ✅ |
| Spend analytics by month, vendor and department, and this month's pace | ✅ |
| The daily scan sends one `stock.low` event a day, audited as `service:stock-alerts` | ✅ |

## How to set it up

1. Copy the env files: `cp .env.example .env` and `cp .dev.vars.example .dev.vars`.
2. Install and set up the database:
   ```
   npm install
   npm run migrate
   node --env-file=.env scripts/app-role-password.ts   # put its output in .env
   ```
3. Run the tests and a local server with `npm test` and then `npm run dev`, and use the MCP Inspector at `http://localhost:8787/mcp`.
4. For production, migrate the `main` branch (see RELEASE.md), run `npx wrangler d1 migrations apply supplyloop-auth --remote`, create the queues `supplyloop-events` and its dead letter queue, run `npm run deploy`, and set the secrets `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`.
5. For the demo companies, sign up two accounts, then run `OWNER_DATABASE_URL=<main owner URL> npm run seed -- <orgId> solar`, and the same again with the other org id and `cool`.

## My demo script (about 3 minutes)

1. "Morning, what needs my attention?" shows the **dashboard**.
2. As staff: "Installations needs 60 Jinko 550W panels from Jinko Solar Distributor." This opens the **request card**, which goes to the manager and then finance.
3. As the manager: "Approve PR-0001". Then as finance: "Approve PR-0001". The purchase order is placed.
4. "Where is PO-0001?" shows the **timeline**, and "Mark it delayed at Jebel Ali" sends an event.
5. "It's in the warehouse, receive it." I type PO-0001 to confirm, and the stock goes up.
6. "Book an install for Mr. Khan, DHA Phase 6, 12 panels", then "Bilal tomorrow 10am". Booking Bilal again at 11am is refused, and the **dispatch board** shows it.
7. "What should we reorder?" shows the **reorder planner**. I pick a department and press **Raise request**, and the request is created from the screen.
8. "Show the purchase board" shows the **kanban**, and "Which vendor is most reliable?" shows the **vendor scorecard**.
9. "When will we run out of panels?" shows the **stock table** with runway pills. "We counted 7 cable rolls" asks me to confirm, and then the row flashes with the new count.
10. "How much did we spend this quarter, and with whom?" shows **spend analytics**.

## My price

**Running cost.** About USD 7 to 12 a month per client: Cloudflare Workers Paid at $5 (shared), Neon Launch at about $5 to $19 (shared), and everything else inside the free quotas.

**Price.** **PKR 35,000 a month** per company for up to 25 users, plus a one time setup fee of **PKR 250,000**. Infrastructure is under 5% of the price, and the margin pays for support. The details are in CLIENT.md.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
