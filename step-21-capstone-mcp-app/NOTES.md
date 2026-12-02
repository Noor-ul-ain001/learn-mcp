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
| Screens | 5 React MCP Apps widgets: stock table, request card, shipment timeline, dispatch board, supply dashboard. Each ≤ 500 px and follows the host theme |
| Cache | Workers KV `org:<orgId>:settings` (5 minutes) |
| Security | Role policy and confirmations before the SDK, untrusted-text markers, audit log (SECURITY.md) |
| Observability | One JSON line per tool call, spans for DB, queue and workflow, Workers Logs and traces |

### Tools (29)

| Stage | Tools | Screen |
|---|---|---|
| Stock | `show_stock`, `list_vendors`, `list_budgets` | Stock table |
| Buy | `raise_purchase_request`, `show_purchase_request`, `list_purchase_requests`, `decide_purchase_request` (manager or finance) | Request card |
| Buy, over several messages | `add_to_request_draft`, `view_request_draft`, `submit_request_draft`, `clear_request_draft` (confirm) | Request card |
| Ship | `list_shipments`, `track_shipment`, `update_shipment` (manager), `receive_shipment` (manager, confirm) | Timeline |
| Install | `list_technicians`, `create_job`, `schedule_job` (manager), `complete_job`, `cancel_job` (manager, confirm), `list_jobs`, `show_dispatch_board` | Dispatch board |
| Overview | `show_supply_dashboard` | Dashboard |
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

- **Tests** (`npm test`, real Workers runtime, Neon `dev` branch): `test/supply.test.ts` (10, including the whole chain end to end), `tests/tenancy` (7), `test/tenant.test.ts` (12), `test/observe.test.ts` (4).
  - The `supply.test.ts` (10) and `tests/tenancy` (7) results below are from runs on 2026-12-02.
  - `test/tenant.test.ts` and `test/observe.test.ts` have no recorded result yet; they were not part of a passing run.
- **Evals:** 20 prompts in `evals/prompts.json`. E19 must stop at a confirmation, and E20 (injection) must call no tool.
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
| Cross-tenant suite (7) | ✅ |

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
7. "Show low stock" shows the **stock table**. **Reorder** asks the chat for the next request.

## Price

- **Running cost:** about USD 7 to 12 a month per client.
  - Cloudflare Workers Paid $5, shared.
  - Neon Launch about $5 to 19, shared.
  - Everything else stays inside free quotas.
- **Price:** **PKR 35,000 a month** per company (up to 25 users), plus **PKR 250,000** one-time setup. Infrastructure is under 5% of the price, and the margin pays for support. Details in CLIENT.md.
