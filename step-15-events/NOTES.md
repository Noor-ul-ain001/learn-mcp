# Step 15 Notes: Events

**Live MCP URL:** https://learn-mcp-step-15.awaismudasir10.workers.dev/mcp

**Project defence video:** _(not recorded yet; I will add the link here, because milestone 4 ends at this step)_

## How I set it up

| Piece | What it is |
|---|---|
| Worker | `learn-mcp-step-15` |
| Queues | `order-imports-step-15` and its dead letter queue from step 12, plus the new `events-step-15` and `events-step-15-dlq`. The Worker produces and consumes both |
| Durable Object | `UserState` from step 11. Each user's object keeps that user's webhook subscriptions, and the company object (`org:<orgId>:company`) keeps which users have subscriptions and the last threshold sent |
| Neon | Shares the `step-10` branch, like steps 11 to 14, because of my account limits. Migration `0015_events.sql` adds the `events` table, with an `(org_id, event_id)` primary key, a `seq` cursor, forced row level security, and only insert and select for the connector role |
| Auth | The shared step 4 D1, with the same `BETTER_AUTH_SECRET` |

## My two events

| Event | Payload | When |
|---|---|---|
| `order.created` | `orderNo`, `orderDate`, `customer` (name only, never email or phone), `total`, `currency`, `lines` | After `create_order` or `submit_draft` succeeds |
| `sales.threshold_reached` | `month`, `total`, `threshold`, `currency` | Once per month, when that month's sales reach the company's `salesThreshold`, which is set with `update_company_settings` |

## How an event travels

1. `create_order` commits the order, puts an `order.created` message on `events-step-15` with the tenant envelope (`orgId`, `userId`, `requestId`) and returns at once, so a slow webhook can never hold up the tool.
2. The queue consumer stores the event in Neon (the primary key drops a second copy of the same `event_id`), checks the monthly threshold and delivers the webhooks.
3. Before each delivery it checks again in D1 that the subscriber is still a member of the company. A removed user gets nothing, and their subscriptions are deleted.
4. If a webhook fails with a timeout or a 5xx, the message is retried up to 5 times and then goes to `events-step-15-dlq`, which only stores the event so it still shows up in poll and in `list_recent_events`.

## Delivery modes (`io.modelcontextprotocol/events`, Beta)

| Mode | In my server |
|---|---|
| Poll (`events/poll`) | Yes, with a `seq:<n>` cursor per company, where `cursor: null` means "from now" |
| Webhook (`events/subscribe`, `events/unsubscribe`) | Yes, for public `https` URLs only (no localhost, IPs or internal names), with a verification challenge first, a Standard Webhooks signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`) and a TTL from 1 minute to 1 day |
| Push (`events/stream`) | No, it returns `-32026 Unsupported`, because a long SSE request on Workers is costly |
| Fallback | The `list_recent_events` tool, for clients without Events |

**Duplicates.** Every event has a stable ID (`order.created:<orderNo>` or `sales.threshold_reached:<month>:<threshold>`), and a webhook retry carries the same `webhook-id`, so a receiver that sees an event twice ignores the copy.

## An example flow from event to task or widget

1. A manager sets a monthly threshold: "Set our monthly sales threshold to 500,000 PKR."
2. Orders come in, and when the month crosses the threshold, `sales.threshold_reached` fires, or appears in `list_recent_events`.
3. The event's description tells the model the next step: "Our sales for 2026-11 reached the threshold. Shall I generate the month's report?" Then `generate_sales_report` starts the step 14 task, and its TaskStatus widget shows the progress.
4. For an `order.created` event, the model can show the order with `list_orders` or open the order form widget.

## What my tests prove

`npm run typecheck` passes. My new `test/events.test.ts` has 9 tests. They cover `events/list`, a duplicate queue delivery being stored once, and `list_recent_events` and `events/poll` showing only the caller's company. Internal callback URLs are refused. A signed webhook goes only to subscribers in the same company, with the same `webhook-id` on a retry. `sales.threshold_reached` fires once per month and not on every later order, push is refused with `-32026`, and a removed member gets nothing. I also updated the tool list in `test/step06.test.ts` to include `list_recent_events`.

## What I fixed in this round

`sales.threshold_reached` was being sent again on every order after the threshold was crossed, and now it is delivered only the first time for each month and threshold. The `sales_threshold` setting was described as a "large-order threshold", and now it says it is the monthly sales threshold behind the event.

## Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), November 2026)

**Claude** has no Events support yet. The rest of my server works there, and `list_recent_events` is the way to see events. **ChatGPT** supports webhook delivery only. In the **MCP Inspector** I send `events/list` and `events/poll` with `cursor: null`, create an order, and then poll again with the returned cursor.

## How I trigger each event

For `order.created`, I ask "Create an order for Events Customer today: 2 Test Product" (or call `create_order`), then "Show recent events". For `sales.threshold_reached`, I say "Set the monthly sales threshold to 1000 PKR", create one more order this month, then ask "Show recent events".

## My screenshots

`claude.png` is from claude.ai on 1 December 2026. I set the threshold to PKR 1,000 and created order SO-0310, and then `list_recent_events` shows `order.created:SO-0310` and `sales.threshold_reached:2026-12:1000`. I chose to test only in Claude, so there is no ChatGPT screenshot.

## A production fix during the Claude test

My first test failed. The production Hyperdrive points at the `step-10` branch, but I had only applied `0015_events.sql` to `step-10-dev`. The order was saved, but the event message failed. Once I applied the migration to `step-10` (both `neondb` and `stockroom_enterprise`), the queue's retry stored both events without me replaying anything by hand. That is the at least once retry doing its job. The lesson I took from it is to run new migrations on the production branch before deploying.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
