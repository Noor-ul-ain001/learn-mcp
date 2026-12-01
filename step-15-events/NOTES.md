# Step 15 Notes: Events

**Live MCP URL:** https://learn-mcp-step-15.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Worker | `learn-mcp-step-15` |
| Queues | `order-imports-step-15` (+ `-dlq`) from step 12, and the new `events-step-15` (+ `events-step-15-dlq`). The Worker is producer and consumer of both |
| Durable Object | `UserState` from step 11. The user object keeps that user's webhook subscriptions; the company object (`org:<orgId>:company`) keeps which users have subscriptions and the last threshold sent |
| Neon | Shares the `step-10` branch, like steps 11 to 14 (account limits). Migration `0015_events.sql` adds the `events` table: `(org_id, event_id)` primary key, a `seq` cursor, forced row-level security, insert and select only for the connector role |
| Auth | Shared step 4 D1, same `BETTER_AUTH_SECRET` |

## The two events

| Event | Payload | When |
|---|---|---|
| `order.created` | `orderNo`, `orderDate`, `customer` (name only, never email or phone), `total`, `currency`, `lines` | After `create_order` or `submit_draft` succeeds |
| `sales.threshold_reached` | `month`, `total`, `threshold`, `currency` | Once per month, when that month's sales reach the company's `salesThreshold` (set with `update_company_settings`) |

## How an event travels

1. `create_order` commits the order, then puts an `order.created` message on `events-step-15` with the tenant envelope (`orgId`, `userId`, `requestId`) and returns at once. A slow webhook can never block the tool.
2. The queue consumer stores the event in Neon (a second copy of the same `event_id` is dropped by the primary key), checks the monthly threshold, and delivers webhooks.
3. Before each delivery it re-checks in D1 that the subscriber is still a member of the company. A removed user gets nothing, and their subscriptions are deleted.
4. If a webhook fails (timeout or 5xx), the message is retried, up to 5 times, then it goes to `events-step-15-dlq`, which only stores the event so it still shows up in poll and `list_recent_events`.

## Delivery modes (`io.modelcontextprotocol/events`, Beta)

| Mode | This server |
|---|---|
| Poll (`events/poll`) | Yes. Cursor `seq:<n>` per company; `cursor: null` means "from now" |
| Webhook (`events/subscribe`, `events/unsubscribe`) | Yes. Public `https` URLs only (no localhost, IPs or internal names), a verification challenge first, Standard Webhooks signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`), TTL from 1 minute to 1 day |
| Push (`events/stream`) | No: `-32026 Unsupported` (a long SSE request on Workers is costly) |
| Fallback | `list_recent_events` tool, for clients without Events |

**Duplicates.** Every event has a stable ID (`order.created:<orderNo>`, `sales.threshold_reached:<month>:<threshold>`), and a webhook retry carries the same `webhook-id`, so a receiver that sees it twice ignores the copy.

## Example flow: event → task or widget

1. A manager sets a monthly threshold: "Set our monthly sales threshold to 500,000 PKR."
2. Orders come in. When the month crosses it, `sales.threshold_reached` fires (or appears in `list_recent_events`).
3. The event's description tells the model the next step: "Our sales for 2026-11 reached the threshold. Shall I generate the month's report?" → `generate_sales_report` starts the step 14 task, and its TaskStatus widget shows progress.
4. For an `order.created` event, the model can show the order with `list_orders` or open the order form widget.

## Tests

- `npm run typecheck`: passes
- New `test/events.test.ts` (9 tests): `events/list`; a duplicate queue delivery stored once; `list_recent_events` and `events/poll` only show the caller's company; internal callback URLs refused; a signed webhook only to subscribers in the same company, with the same `webhook-id` on a retry; `sales.threshold_reached` once per month, not on every later order; push refused with `-32026`; a removed member gets nothing
- `test/step06.test.ts` tool list updated with `list_recent_events`

## Fixes in this round

- `sales.threshold_reached` was sent again on every order after the threshold was crossed. Now it is delivered only the first time for a month and threshold.
- The `sales_threshold` setting was described as a "large-order threshold"; it now says it is the monthly sales threshold behind the event.

## Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), November 2026)

- **Claude:** no Events support yet. The rest of the server works there, and `list_recent_events` is the way to see events.
- **ChatGPT:** webhook delivery only.
- **MCP Inspector:** send `events/list`, `events/poll` with `cursor: null`, create an order, then poll again with the returned cursor.

## How to trigger each event

- `order.created`: ask "Create an order for Events Customer today: 2 Test Product" (or call `create_order`), then "Show recent events".
- `sales.threshold_reached`: "Set the monthly sales threshold to 1000 PKR", create one more order this month, then "Show recent events".

## Screenshots

- `claude.png`: claude.ai (2026-12-01). Threshold set to PKR 1,000, order SO-0310 created, then `list_recent_events` shows `order.created:SO-0310` and `sales.threshold_reached:2026-12:1000`
- ChatGPT: not tested (Claude only, by choice)

## Production fix during the Claude test

The first test failed: the production Hyperdrive points at the `step-10` branch, and `0015_events.sql` had only been applied to `step-10-dev`. The order was saved, but the event message failed. After the migration was applied to `step-10` (both `neondb` and `stockroom_enterprise`), the queue's retry stored both events with no manual replay. This is the at-least-once retry doing its job. Lesson: run new migrations on the production branch before deploying.

## Project defence

Not recorded yet.
