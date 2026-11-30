# Step 12 Notes: Queues

**Live MCP URL:** https://learn-mcp-step-12.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Worker | `learn-mcp-step-12` (producer and consumer of `order-imports`, consumer of `order-imports-dlq`) |
| Queues | `order-imports` (batch 5 messages, wait 5 s, 3 retries, 30 s retry delay, dead letters to `order-imports-dlq`); `order-imports-dlq` (5 retries, 60 s delay) |
| Neon | Shares step 10's `step-10` branch and Hyperdrive configs, like step 11 (account limits: 10 branches, 10 Hyperdrive configs). Migration `0012_order_imports.sql` adds only new tables, so earlier steps are unaffected. Applied to `neondb` and `stockroom_enterprise` on `step-10` (live) and `step-10-dev` (local and tests) |
| Auth | Shared step 4 D1, same `BETTER_AUTH_SECRET` (re-set from `.dev.vars` after the first deploy) |

## What I built

- **`bulk_import_orders` (admin only, write):** checks the header `customer,order_date,product,quantity`, a 100,000-character and 1,000-row limit, records the import in `imports`, splits the rows into batches of 50 and sends them with `sendBatch`, each message carrying the step 7 tenant envelope (`orgId`, `userId`, `requestId`). It returns the import ID right away; nothing slow runs inside the tool call.
- **Queue consumer (same Worker):** for each message it
  1. drops a malformed message (retrying would not fix it);
  2. re-checks in D1 that the user who started the import is still a member **and still an admin**. If not, it marks the import `refused` with a reason and writes nothing;
  3. checks that the import belongs to that company (row-level security hides other companies' imports);
  4. turns each row into an order through the tenant router, each row in its own savepoint, recording the result in `import_rows` keyed by `(import_id, row_no)`.
- **Idempotency:** a row already in `import_rows` is skipped, so a message delivered twice never creates a duplicate order. If two copies run at the same moment, the primary key makes one batch roll back (including its orders) and retry.
- **Retry or not:** bad rows (unknown customer or product, bad date, bad quantity, wrong column count) are recorded as failed with a reason and **not** retried. Database or network errors roll back the whole batch and **retry** it. After 3 retries, the message goes to the dead-letter queue, whose consumer marks the remaining rows failed so the import always finishes.
- **`get_import_status` (read-only):** rows done, failed (first 10 rows plus counts by reason), pending, and whether it has finished. It shows only the caller's own imports in their company, and with no ID it shows the latest one.

## Tests

- `npm run typecheck`: passes
- `npm test`: 163 passed (11 files) plus the app-layer data matrix. The new `test/imports.test.ts` covers CSV checks, an end-to-end import through the local queue (3 good rows and 5 bad rows), a message delivered twice, the dead-letter consumer, a malformed message, a **demotion** and a **removal** after the import started (both refused, with no orders written), and tenant isolation (another company can't see an import or feed rows into it).

## Sample CSV (2 good rows, 3 bad)

```csv
customer,order_date,product,quantity
Lahore Mart,2026-11-20,Wheat Flour 10kg,12
Quetta Store,2026-11-21,Basmati Rice 5kg,6
Lahore Mart,2026-11-22,Unicorn Milk,3
Lahore Mart,2099-01-01,Wheat Flour 10kg,2
Quetta Store,2026-11-23,Basmati Rice 5kg,-4
```

## Prompts to try in Claude and ChatGPT

1. "Import these orders for me:" followed by the CSV above.
2. "Check on that import." (repeat until it says finished)
3. "Which rows failed and why? Fix what you can and import only the fixed rows."

The queues are in the Cloudflare dashboard under **Storage & Databases → Queues → order-imports** (and `order-imports-dlq`), with message counts, backlog and consumer status.

## Looking ahead: file uploads

Here the CSV travels as text inside the tool call, so it passes through the model's context and must stay small. Once clients support MCP's File Uploads extension, `bulk_import_orders` would change like this: the tool would return a pre-signed upload URL for Cloudflare R2 under a key such as `org:<orgId>:imports:<importId>.csv`, the client would upload the file directly, and a follow-up call (or an R2 event notification) would start the import. The consumer would read the rows from R2 in chunks instead of from the message, so imports could be much larger without ever passing through the model. The tenant envelope, the re-checks and idempotency would stay the same.

## Note

A `learn-mcp-step-12` Worker and the `order-imports` queues already existed from an earlier attempt (2026-11-26). This deploy replaced that Worker under the same name and reused those queues.

## Screenshots

- `claude.png`: the sample CSV imported in Claude (2 orders imported, 3 rows rejected with reasons) and get_import_status showing it finished
- ChatGPT test skipped for now
