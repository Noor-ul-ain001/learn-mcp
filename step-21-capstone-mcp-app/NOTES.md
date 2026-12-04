# Step 21 Notes: SupplyLoop (Capstone)

**Live MCP URL:** https://supplyloop.awaismudasir10.workers.dev/mcp

**Staging:** https://supplyloop-staging.awaismudasir10.workers.dev/mcp

**Project defence video:** _(add the link after recording)_

**Demo video (≤ 3 min):** _(add the link after recording)_

Client brief, proposal and acceptance tests are in [CLIENT.md](CLIENT.md), the threat model in [SECURITY.md](SECURITY.md), and releases with rollback in [RELEASE.md](RELEASE.md).

## The product

**SupplyLoop** runs a solar and AC distributor's whole process from the chat, as one data chain:

```
Buy                            Ship                        Stock                 Install
request ──► approvals ──► purchase order ──► milestones ──► received ──► job ──► technician slot ──► done
(staff)  (manager, finance) (budget check)  (delayed→event)  (+stock)  (reserves) (no double booking) (−stock)
```

- A request becomes a PO, the PO becomes a shipment, the shipment becomes stock, and stock is reserved by jobs.
- Stock on hand is never stored. It is the sum of `stock_movements` (3NF), so every number traces back to a delivery or an installation.

## Architecture

| Piece | Choice |
|---|---|
| Server | Cloudflare Worker `supplyloop`, `createMcpHandler`, Streamable HTTP at `/mcp`, stateless |
| Sign-in | Better Auth (OAuth 2.1, CIMD), organization plugin, D1 `supplyloop-auth`. Roles: `admin` = manager, `finance`, `member` = staff |
| Data | Neon project `supplyloop` (branches `main`, `staging`, `dev`). FORCE row-level security on every business table. Role `supplyloop_app` has no BYPASSRLS. Hyperdrive with caching off |
| Tenant | Company from the verified token. The role is re-read from D1 on every request. No tool takes a company or user id |
| Screens | 8 React MCP Apps widgets: stock table, request card, shipment timeline, dispatch board, supply dashboard, reorder planner, purchase board, vendor scorecard. Each ≤ 500 px and follows the host theme |
| Cache | Workers KV `org:<orgId>:settings` (5 minutes) |
| Security | Role policy and confirmations before the SDK, untrusted-text markers, audit log (SECURITY.md) |
| Observability | One JSON line per tool call, spans for DB, queue and workflow, Workers Logs and traces |

### Tools (36)

| Stage | Tools | Screen |
|---|---|---|
| Stock | `show_stock` (with a runway forecast), `adjust_stock` (manager, confirm: count or write-off), `stock_history`, `list_vendors`, `list_budgets` | Stock table |
| Buy | `raise_purchase_request`, `show_purchase_request`, `list_purchase_requests`, `decide_purchase_request` (manager or finance) | Request card |
| Buy, over several messages | `add_to_request_draft`, `view_request_draft`, `submit_request_draft`, `clear_request_draft` (confirm) | Request card |
| Ship | `list_shipments`, `track_shipment`, `update_shipment` (manager), `receive_shipment` (manager, confirm) | Timeline |
| Install | `list_technicians`, `create_job`, `schedule_job` (manager), `complete_job`, `cancel_job` (manager, confirm), `list_jobs`, `show_dispatch_board` | Dispatch board |
| Overview | `show_supply_dashboard` | Dashboard |
| Plan and compare | `suggest_reorders` (forecast-aware), `show_purchase_board`, `show_vendor_scorecard`, `show_spend_analytics` | Reorder planner, purchase board (kanban), vendor scorecard, spend analytics |
| Company | `get_company_settings`, `update_company_settings` (manager), `list_my_companies`, `list_company_members`, `invite_member`, `remove_member` (confirm) | n/a |
| Events fallback | `list_recent_events` | n/a |

## Extras: the 3 chosen

### 1. Workflow: approvals and waiting for delivery (`src/approval-workflow.ts`)

- **Need:** an approval waits for people, often for days: a manager, then finance above the threshold. Nobody deciding means a reminder and then expiry. After approval the PO waits weeks for delivery, with a weekly "still late" alert.
- **Why simpler isn't enough:**
  - A tool call can't wait for days.
  - A Queue handles independent messages, not one job with ordered steps and waits.
  - A Durable Object alarm would mean writing retries and step state by hand.
- **Cost:** about 4 to 8 steps per request, effectively free at 200 requests a month.
- **Authority at run time:**
  - Each decision is re-checked against D1 when the Workflow applies it. A demoted approver, or the requester, is refused.
  - The budget is checked in the order transaction, with the department row locked.

### 2. Events: `po.approved`, `shipment.delayed`, `delivery.received`, `job.completed`, `approval.overdue`

- **Need:** the office learns about a late container or a PO going out straight away.
- **Delivery:** poll and webhook (signed).
- **Fallback:** `list_recent_events` for clients without the Events extension.
- **Cost:** one queue message and one Neon row per event.

### 3. Durable Object: a request draft over several messages, plus rate limits (`src/user-state.ts`)

- **Need:** staff build orders in conversation, and two "send" clicks must not create two requests.
- **Why not KV or Neon:** KV is eventually consistent, and Neon would store half-finished requests as business data.
- **Cost:** one sleeping object per active user.

### Advanced features (0.3.0)

- **Stock forecast** (`stockLevels` in `src/supply.ts`): average daily use over the last 90 days of installations (or the product's age, at least 7 days), days of cover, a stock-out date, and a runway: `critical` when it runs out before the preferred vendor's lead time even counting what is on order, `soon` within 14 days. It shows in `show_stock`, the dashboard ("running out soonest") and the reorder planner, which now also lists products that are above their reorder point but forecast to run out, with a target of the lead time plus 30 days of use.
- **Stock counts and write-offs** (`adjust_stock`, `stock_history`): a manager records a cycle count (the difference becomes a movement) or a write-off, with a required reason. Confirmation first (type the product), rate-limited, and nothing is ever deleted: each correction is a new movement with who and why (migration `0003_counts_and_alerts.sql`).
- **Spend analytics** (`show_spend_analytics`, new widget): spend by month against the monthly budget, by vendor, by department against its budget for the period, top products, the change against the previous period, and this month's projected spend at the current pace.
- **Daily low-stock alert** (`src/alerts.ts`, Cron Trigger `0 3 * * *` = 08:00 Pakistan): every company is scanned under the service identity `service:stock-alerts` (read stock, send one event; no writes to business data), and one `stock.low` event a day goes out through the Events extension (poll, webhook, `list_recent_events`). Each scan is audited as the service, and one company's failure doesn't stop the others.
- **UI polish:** skeleton loading and a clear error box in every widget, a coloured icon header per stage, zebra and hover rows with sticky headers, a flash on the row a correction just changed, and runway pills. Widget URIs bumped (`-v3`, `-v2`) so hosts load the new HTML.

### Kept simpler on purpose

- **Double booking:** a Postgres `EXCLUDE USING gist` constraint rejects overlapping slots for one technician, even when two managers book in the same second.
- **Budget:** a `FOR UPDATE` lock on the department row.
- Both are enforced where the data lives, which is simpler than a Durable Object.

### Extras left out

- **SSO:** 25 staff use email sign-in, and nobody has asked for it.
- **Enterprise tier:** no customer requires its own database.
- **Search by meaning:** all the data is structured, with no documents.
- **Resources and prompts:** the tool descriptions and screens are enough.
- **Skills:** the approval rules are settings, not free-text know-how.
- **Queues for bulk import:** the catalog has about 50 items and is entered once.
- **Tasks:** long waits live in the Workflow, and the card shows their status.
- **Self-serve billing:** a bespoke build, invoiced monthly.
- **Directory listing:** the app is private to the client.

## Tenant isolation

- **Sample companies:** Alpha and Bravo in the cross-tenant suite. The seed has two profiles (`solar`, `cool`).
- **Two walls:** row-level security, plus `WHERE org_id = $1` in every query.
- **Repeating numbers:** each company has its own PR-0001, PO-0001 and JOB-0001. Only the token decides which one you get.
- **Keys and objects:** KV keys and Durable Object names start with `org:<orgId>`.
- **Background work:** Queue and Workflow messages carry the tenant envelope, which is re-checked before acting.
- **Proof:** `tests/tenancy/cross-tenant.test.ts`, 7 tests. They try:
  - every read tool with the other company's numbers and ids
  - every write tool against the other company's records
  - the same PO number
  - a raw query with no `WHERE` clause, and an insert in the other company's name
  - KV keys and Durable Object drafts
  - choosing a company you don't belong to, and access after removal

**Decision for the defence:**
- **Decision:** numbers are per company, so both companies have a PR-0001.
- **Why it's safe:** every lookup runs inside the caller's tenant transaction. The test asks for PR-0001 and must get its own company's request.
- **The alternative, rejected:** global numbers would leak how busy other companies are.

## Evaluation

- **Tests** (`npm test`, real Workers runtime, Neon `dev` branch): `test/supply.test.ts`, `test/advanced.test.ts` (9: forecast, counts and write-offs, spend analytics, daily scan), `tests/tenancy` (cross-tenant, now also covering `show_spend_analytics`, `stock_history` and `adjust_stock`), `test/tenant.test.ts`, `test/observe.test.ts`.
  - Run on 2026-12-04: **5 files, 45 tests, all passing**, and `npm run typecheck` clean.
- **Evals:** 25 prompts in `evals/prompts.json` (E21 to E25 cover the forecast, spend analytics, counts, write-offs and stock history). E19 must stop at a confirmation, and E20 (injection) must call no tool.
  - **Not run yet:** this needs the deploy and an API key (`npm run evals -- --url=<live /mcp>`).

| Test | Result |
|---|---|
| Whole chain: raise → manager → finance → PO → delayed → receive → job → double booking refused → complete | ✅ |
| Own request can't be self-approved; staff get 403; finance can't decide the manager step | ✅ |
| Workflow: over budget → refused | ✅ |
| Workflow: demoted approver → refused | ✅ |
| Workflow: no decision → reminder → expired | ✅ |
| Vendor note returned as untrusted data; confirmations on receive and cancel | ✅ |
| Durable Object draft; two submits at once → one request | ✅ |
| Cross-tenant suite (7), with the new tools | ✅ |
| Forecast: days of cover and critical runway; forecast-driven reorder line | ✅ |
| `adjust_stock`: staff 403, confirmation first, count and write-off recorded with reason; over-write-off and no-change refused | ✅ |
| Spend analytics by month, vendor, department and this month's pace | ✅ |
| Daily scan: one `stock.low` event a day, audited as `service:stock-alerts` | ✅ |

## Setup

1. Copy the env files: `cp .env.example .env` and `cp .dev.vars.example .dev.vars`.
2. Install and set up the database:
   ```
   npm install
   npm run migrate
   node --env-file=.env scripts/app-role-password.ts   # put its output in .env
   ```
3. Run the tests and a local server: `npm test`, then `npm run dev`. Use MCP Inspector at `http://localhost:8787/mcp`.
4. Production:
   - Migrate the `main` branch (RELEASE.md).
   - `npx wrangler d1 migrations apply supplyloop-auth --remote`
   - Create the queues `supplyloop-events` and `-dlq`.
   - `npm run deploy`
   - Set the secrets `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`.
5. Demo companies:
   - Sign up two accounts.
   - Run `OWNER_DATABASE_URL=<main owner URL> npm run seed -- <orgId> solar`, then the same with the other org id and `cool`.

## Demo script (≈ 3 minutes)

1. "Morning, what needs my attention?" shows the **dashboard**.
2. As staff: "Installations needs 60 Jinko 550W panels from Jinko Solar Distributor." This opens the **request card** (manager, then finance).
3. As manager: "Approve PR-0001". As finance: "Approve PR-0001". The PO is placed.
4. "Where is PO-0001?" shows the **timeline**. "Mark it delayed at Jebel Ali" sends an event.
5. "It's in the warehouse, receive it." Type PO-0001 to confirm, and the stock goes up.
6. "Book an install for Mr. Khan, DHA Phase 6, 12 panels", then "Bilal tomorrow 10am". Bilal again at 11am is refused. The **dispatch board** shows it.
7. "What should we reorder?" shows the **reorder planner**. Pick a department, then **Raise request**, and the request is created from the screen.
8. "Show the purchase board" shows the **kanban**. "Which vendor is most reliable?" shows the **vendor scorecard**.
9. "When will we run out of panels?" shows the **stock table** with runway pills. "We counted 7 cable rolls" asks to confirm, then the row flashes with the new count.
10. "How much did we spend this quarter, and with whom?" shows **spend analytics**.

## Price

- **Running cost:** about USD 7 to 12 a month per client.
  - Cloudflare Workers Paid $5, shared.
  - Neon Launch about $5 to 19, shared.
  - Everything else stays inside free quotas.
- **Price:** **PKR 35,000 a month** per company (up to 25 users), plus **PKR 250,000** one-time setup. Infrastructure is under 5% of the price, and the margin pays for support. Details in CLIENT.md.
