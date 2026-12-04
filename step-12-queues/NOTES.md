# Step 12 Notes: Queues

**Live MCP URL:** https://learn-mcp-step-12.awaismudasir10.workers.dev/mcp

## How I set it up

| Piece | What it is |
|---|---|
| Worker | `learn-mcp-step-12`, which produces and consumes `order-imports` and consumes `order-imports-dlq` |
| Queues | `order-imports` (batches of 5 messages, a 5 second wait, 3 retries, a 30 second retry delay, and dead letters going to `order-imports-dlq`), and `order-imports-dlq` (5 retries with a 60 second delay) |
| Neon | Shares step 10's `step-10` branch and Hyperdrive configs, like step 11, because of my account limits of 10 branches and 10 Hyperdrive configs. Migration `0012_order_imports.sql` only adds new tables, so earlier steps are not affected. I applied it to `neondb` and `stockroom_enterprise` on `step-10` (live) and `step-10-dev` (local and tests) |
| Auth | The shared step 4 D1, with the same `BETTER_AUTH_SECRET`, which I set again from `.dev.vars` after the first deploy |

## What I built

**`bulk_import_orders`** is a write tool for admins only. It checks the header `customer,order_date,product,quantity` and the limits of 100,000 characters and 1,000 rows, records the import in `imports`, splits the rows into batches of 50 and sends them with `sendBatch`. Each message carries the step 7 tenant envelope (`orgId`, `userId`, `requestId`). The tool returns the import ID straight away, so nothing slow runs inside the tool call.

**The queue consumer** runs in the same Worker and handles each message in four stages. First it drops a malformed message, because retrying would not fix it. Then it checks again in D1 that the user who started the import is still a member **and still an admin**, and if not, it marks the import `refused` with a reason and writes nothing. Next it checks that the import belongs to that company, since row level security hides other companies' imports. Finally it turns each row into an order through the tenant router, each row in its own savepoint, and records the result in `import_rows`, keyed by `(import_id, row_no)`.

**Idempotency.** A row that is already in `import_rows` is skipped, so a message delivered twice never creates a duplicate order. If two copies run at exactly the same moment, the primary key makes one batch roll back, orders included, and retry.

**When I retry and when I do not.** Bad rows, such as an unknown customer or product, a bad date, a bad quantity or the wrong number of columns, are recorded as failed with a reason and are **not** retried. Database or network errors roll back the whole batch and **retry** it. After 3 retries the message goes to the dead letter queue, whose consumer marks the remaining rows as failed, so every import always finishes.

**`get_import_status`** is read only. It shows how many rows are done, failed (the first 10 rows plus counts by reason) and pending, and whether the import has finished. It shows only the caller's own imports in their company, and with no ID it shows the latest one.

## What my tests prove

`npm run typecheck` passes, and `npm test` passes 163 tests in 11 files plus the app layer data matrix. My new `test/imports.test.ts` covers the CSV checks, a full import through the local queue (3 good rows and 5 bad ones), a message delivered twice, the dead letter consumer, a malformed message, a **demotion** and a **removal** after the import started (both refused, with no orders written), and tenant isolation, where another company can neither see an import nor feed rows into it.

## My sample CSV (2 good rows and 3 bad ones)

```csv
customer,order_date,product,quantity
Lahore Mart,2026-11-20,Wheat Flour 10kg,12
Quetta Store,2026-11-21,Basmati Rice 5kg,6
Lahore Mart,2026-11-22,Unicorn Milk,3
Lahore Mart,2099-01-01,Wheat Flour 10kg,2
Quetta Store,2026-11-23,Basmati Rice 5kg,-4
```

## Prompts I use in Claude and ChatGPT

1. "Import these orders for me:" followed by the CSV above.
2. "Check on that import." which I repeat until it says it has finished.
3. "Which rows failed and why? Fix what you can and import only the fixed rows."

I can see the queues in the Cloudflare dashboard under **Storage & Databases → Queues → order-imports** (and `order-imports-dlq`), with their message counts, backlog and consumer status.

## Looking ahead to file uploads

Right now the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small. Once clients support MCP's File Uploads extension, I would change `bulk_import_orders` so the tool returns a pre signed upload URL for Cloudflare R2 under a key such as `org:<orgId>:imports:<importId>.csv`. The client would upload the file directly, and a follow up call or an R2 event notification would start the import. The consumer would then read the rows from R2 in chunks instead of from the message, so imports could be much larger without ever passing through the model. The tenant envelope, the checks and the idempotency would all stay the same.

## A note on an earlier attempt

A `learn-mcp-step-12` Worker and the `order-imports` queues already existed from an earlier attempt on 26 November 2026. This deploy replaced that Worker under the same name and reused those queues.

## My screenshots

`claude.png` shows the sample CSV imported in Claude, with 2 orders imported and 3 rows rejected with reasons, and `get_import_status` showing it finished. I skipped the ChatGPT test for now.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
