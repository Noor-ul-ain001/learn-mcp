Live MCP URL: https://learn-mcp-step-15.learn-mcp-steps-11-15.workers.dev/mcp

> **Redeployed on 2026-12-10 to a third Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-15.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to another free account, with its own D1 sign-in database, settings KV namespace, Hyperdrive configs and queues on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-15`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-15` (project `learn-mcp-step14`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-15-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 15 notes: Events

The server now emits two business events through the MCP Events extension (`io.modelcontextprotocol/events`, Beta):

| Event | When | Payload (small, no personal data) |
| --- | --- | --- |
| `order.created` | an order commits (`create_order`, a submitted draft, an imported row) | order number, date, total, item count |
| `sales.threshold_reached` | an order takes the month's sales across the company's `monthly_sales_target` | month, target, total so far |

**Client support (checked December 2026 on the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)):**

- **Claude (web, Desktop):** not listed for Events. The rest of the server works there, and the `list_recent_events` tool is the fallback ("What happened since this morning?").
- **ChatGPT:** listed for Events with **webhook** delivery, which this server offers.

## How it works

### The transactional outbox (`db/migrations/0016_events.sql`, `src/events/outbox.ts`)

- An event is written to `event_outbox` **in the same transaction** as the change that caused it. An order that rolls back leaves no event; an order that commits always has one, even if the queue send after the commit fails.
- Each event has a stable `event_id` (the same in every delivery and retry) and a business `dedupe_key` (the order number, or `<month>:<target>`). A unique index makes a repeated write, such as a retried import row, a no-op.
- `event_outbox` is under the same row-level security as every business table, and carries `org_id`, `caused_by` and `request_id` (the tenant envelope).

### Delivery modes (`src/events/extension.ts`)

- **`events/list`:** both events, with their payload JSON Schemas (from the Zod schemas in `src/events/contracts.ts`).
- **Poll (`events/poll`):** reads the company's outbox from a cursor. A null cursor starts from now. The cursor is sealed, so a made-up one is refused. Stateless, and nothing is ever missed.
- **Webhook (`events/subscribe`, `events/unsubscribe`):** the subscription (URL, secret, expiry up to 7 days) lives in the user's `UserState` Durable Object (`org:<orgId>:user:<userId>`), and `event_subscribers` in Neon records which users of a company hold one.
  - Before saving, the server checks the URL (https only, no private or local addresses) and the secret, and the endpoint must pass a verification handshake.
  - Each delivery is signed the Standard Webhooks way: `webhook-id`, `webhook-timestamp`, `webhook-signature` (`v1,` + HMAC-SHA256 over `id.timestamp.body`).
- **Push (`events/stream`):** not offered. A stateless Worker can't hold an SSE stream open for hours.

### Background delivery (`src/events/consumer.ts`)

- After a commit, the tool sends "deliver this company's new events" to the `learn-mcp-step-15-events` queue, with the tenant envelope.
- The consumer re-checks each subscriber's membership before sending; a removed user's subscriptions are dropped.
- A failed delivery is retried up to 4 times (30 s, 60 s, 120 s, then up to 10 minutes) with the **same** `webhook-id`, so a receiver can drop duplicates.
- A message that keeps failing on the database lands in the DLQ, which logs it; the **sweeper** (a Cron Trigger every 10 minutes, running as the `events` service identity) asks again for every company, so nothing stays unpublished.

## Tenant isolation

- Poll and `list_recent_events` read under row-level security, so one company never sees another's events (tested on the shared and the dedicated tier).
- A webhook only goes to subscribers in the event's company, found through that company's `event_subscribers` rows and Durable Object names built from the verified company and user.
- Event names take no arguments and no tool, method or event takes a company or user id.

## Tests

`npm test`: 239 tests in 23 files, all passing. New file `test/events.test.ts` (11 tests):

- `events/list` describes both events and both modes.
- Poll starts from now, returns a new order's event once, and writes none for an order that rolled back.
- `sales.threshold_reached` fires once when the month crosses the target.
- Unknown events, arguments and forged cursors are refused.
- Tenant isolation by poll, by `list_recent_events` and by webhook.
- Webhooks: signed, duplicates ignored, retried with the same id and given up after the last try, stopped for a removed user, unsafe URLs and failed handshakes refused.

## Setup (how to rebuild this step)

1. **Copy:** step 14's code. New D1 `learn-mcp-step-15-auth` (auth migrations applied), and queues `learn-mcp-step-15-order-imports`, `-order-imports-dlq`, `-events` and `-events-dlq`.
2. **Neon:** branch `step-15` from `step-14` in the `learn-mcp-step14` project; migrations 0001 to 0016 on both tenant databases (`node scripts/migrate.ts --all --target=prod`); two Hyperdrive configs, caching off (`node scripts/connector.ts --all --target=prod`).
3. **Deploy:** `npm run deploy`, then `npx wrangler secret put BETTER_AUTH_SECRET`.

> In PowerShell, `npm run x -- --flag` drops the flags. Run the script directly instead: `node scripts/migrate.ts --all --target=prod --status`.

## Test plan per client

| | Claude (web, Desktop) | ChatGPT |
| --- | --- | --- |
| **Subscribe** | Not supported; skip. | Connect the server, subscribe to `order.created` (webhook). |
| **Trigger** | "Create an order for 2 units of …" | the same |
| **Receive** | "What events happened today?" (`list_recent_events`) shows `order.created`. | the event arrives; also check `list_recent_events`. |

## Screenshots

`claude.png` retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 7 Dec 2026.

- `claude.png`: Claude placing order SO-0306 for Karachi Foods, then listing the last hour's events with `list_recent_events`: one `order.created` event for SO-0306 with the matching total. Claude doesn't support the Events extension yet, so this tool is the fallback.
- `chatgpt.png`: ChatGPT preparing a company activity feed with the latest orders, the bulk import and the report jobs. It doesn't show a webhook event arriving.

## Project defence

- Video link: _(to add: this is a milestone step)_

## Reflection

- What I learned: An event tells a client that something happened, like a new order, without the client asking again and again. I write the event in the same transaction as the change, so an order that is saved always has its event and an order that fails has none.
- What was hard and how I got past it: The threshold event first didn't arrive because of a database problem. The event was still saved in the outbox, so after the fix the retry delivered it. This showed me why the outbox is safer than sending the event straight away.
- What I will learn next on my own: I want to learn more about webhook security, like signing each delivery and checking the URL, and how a receiver should drop repeated deliveries.
