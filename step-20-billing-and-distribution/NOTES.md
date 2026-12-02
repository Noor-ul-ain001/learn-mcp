# Step 20 Notes: Billing and Distribution

**Live MCP URL:** https://learn-mcp-step-20.awaismudasir10.workers.dev/mcp

Directory materials: [DISTRIBUTION.md](DISTRIBUTION.md).

## Plans

| Plan | Price | Tool calls a month | Background imports and reports |
|---|---|---|---|
| Free | $0 | 300 | No |
| Pro | $19 | 5,000 | Yes |
| Team | $49 | 25,000 | Yes |

**Why these numbers:**
- One tool call is a few Neon queries plus a Worker request. At Free's 300 calls, a company costs well under a cent of Cloudflare and Neon usage.
- Reports (25 calls per month covered) and imports (10) run Queues and Workflows, so they cost more and are paid-only.
- A year-long report uses 300 calls, which is 6% of Pro, so the server asks for confirmation first. On Team it's 1.2%, so it doesn't ask.

## How the check works

- **Every call:** `billingGate` (in `src/billing.ts`) runs on `/mcp` after the role policy and before the SDK.
  - The plan and this month's usage live in a `CompanyMeter` Durable Object named `org:<orgId>`.
  - The meter checks and counts in one step, so 20 calls arriving together can't pass the limit.
  - Neon (`company_billing`) is the source of truth. The meter keeps a copy, refreshed after every webhook and by `get_my_plan`.
- **Limit reached:** the call is refused with a clear message (used, limit, reset date).
  - Admins also get the upgrade path: `upgrade_plan`, or a 15-minute sealed checkout link.
  - Members are told to ask an admin.
- **Upgrade:**
  - `upgrade_plan` (admins only) returns a URL-mode elicitation that opens `/billing/checkout?t=…`. Clients without elicitation get the same link as text.
  - The link re-checks in D1 that the user is still an admin, creates the Stripe Checkout session on the server and records it in `checkout_sessions`, then redirects to Stripe.
  - Card details only ever go into Stripe's page.
- **Webhook** (`/billing/webhook`):
  - It verifies Stripe's signature (with a 5-minute tolerance).
  - It finds the company only from our own record (session or subscription ID), through a narrow RLS policy (`stripe_ref_lookup`, migration 0018) that shows one row only when the transaction knows its exact Stripe ID. There's no `SECURITY DEFINER` (lesson 19.10), and it never uses metadata.
  - It applies each event once (`stripe_events`) and ignores events older than the last one applied (`last_event_at`).
- **Background work:** imports and reports check `backgroundStopReason()` (in Neon) before their consequential steps. A cancellation stops queued work with a clear reason.
- **Where billing data lives:** always in the shared database (it's control-plane data), under row-level security per company.

## Tests

`test/billing.test.ts`: 12 tests, all passing:

- A free company is refused background work, and the message explains how to upgrade.
- 20 concurrent calls at 290/300 give exactly 10 allowed and 10 limited, and the usage stays at 300.
- A year-long report on Pro asks first (form elicitation). A decline uses nothing, another company's state is refused, and accepting counts 300.
- A member (not an admin) trying `upgrade_plan` gets 403.
- The URL elicitation opens checkout, and the plan doesn't change until the webhook arrives.
- The checkout link creates and records the session for the right company. A demoted admin's link gets 403, and a tampered link gets 400.
- A webhook with a bad signature gets 400.
- A session recorded for A changes only A, even when the metadata names B.
- A duplicate event is applied once, and an older event can't undo a cancellation.
- An unknown subscription gets 409, so Stripe retries.
- An import queued on Team is refused at run time after the subscription is cancelled.

## Setup (done 2026-12-02)

- Stripe test mode: the `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` Worker secrets are set.
- `npm run stripe:setup` created the Pro and Team prices.
- `npm run stripe:webhook` created the webhook endpoint for the 3 events.
- Billing migrations 0017 and 0018 are on the dev and prod Neon branches.
- `/privacy` and `/terms` are live.

## Still to do (by me)

- [x] `claude.png`: a Free company asking for a year-end report is refused (background work needs Pro), and `get_my_plan` shows the usage and upgrade options.
- [ ] `claude-upgraded.png`: after a test-mode upgrade (card 4242 4242 4242 4242), `get_my_plan` shows Pro.
- [ ] `chatgpt.png`: the same in ChatGPT.
