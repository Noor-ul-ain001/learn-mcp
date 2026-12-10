Live MCP URL: https://learn-mcp-step-12.learn-mcp-steps-11-15.workers.dev/mcp

> **Redeployed on 2026-12-10 to a third Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-12.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to another free account, with its own D1 sign-in database, settings KV namespace, Hyperdrive configs and queues on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-12`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-12` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-12-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 12 notes: Background work with Queues

New customers can now import years of orders from a CSV without blocking the chat:

- **`bulk_import_orders`** (admins only):
  1. checks the header and the size limits (at most 2,000 rows and 200,000 characters);
  2. records the import in Neon;
  3. sends the rows to the `learn-mcp-step-12-order-imports` queue in batches of 50, each message wrapped in the tenant envelope;
  4. returns an `import_id` straight away.
- **The queue consumer**, in the same Worker as `/mcp`, turns each row into an order.
- **`get_import_status`** reports the rows imported, the rows failed (with the CSV line number and the reason), the rows still waiting, and whether the import has finished.

## Design

- **Message:** `{ kind, tenant: { orgId, userId, requestId }, importId, batch, rows[≤50] }`.
  - It is checked with Zod on arrival. A malformed message is acknowledged and dropped, because retrying can't fix it.
  - There is no role in the message: the consumer always asks the sign-in database.
- **Authority at run time:**
  - Before each batch, the consumer re-reads the user's current membership and role (`currentMembership` in D1).
  - If the user has been removed or demoted to member, the import is marked `refused` with a reason the user can read, and no order is made.
  - Removed users have no membership left, so `companyPlacement()` still finds the company's database to write that reason in.
- **Tenant isolation:**
  - The consumer writes through `withTenant()`, the same transaction helper as the tools (row-level security, the company set per transaction). It was split out of `forTenant()` for work with no `/mcp` request.
  - The import must belong to the envelope's company and have been started by the envelope's user; anything else is "not found" and is acknowledged, never retried.
- **Idempotency (at-least-once delivery):** each row's result goes into `import_rows`, keyed by `(org_id, import_id, row_no)`, in the same transaction as the order it makes.
  - A redelivered message finds its rows already recorded and skips them.
  - An advisory lock per import makes two deliveries of the same batch take turns.
- **Errors:**
  - **Not retried:**
    - A bad row (unknown customer or product, a bad or future date, a quantity that isn't a whole number from 1 to 10,000). Each one rolls back to its own savepoint, is recorded as failed with a reason, and the other rows go on.
    - A malformed message, or an import that isn't found.
  - **Retried:** the database being unreachable (`DatabaseError`) or a dedicated database that isn't bound (`TenantDatabaseMissing`). The whole batch is rolled back and retried after 10, 20, then 40 seconds.
  - **After 3 retries:** the message moves to `learn-mcp-step-12-order-imports-dlq`. That queue's consumer records the rows that are left as failed ("could not be imported after several tries"), so the import still finishes instead of waiting forever. It writes only the import's own records, never an order, and logs `actor: "service:import-dead-letter"`.
- **Queue settings (`wrangler.jsonc`):**
  - `max_batch_size` 5 with `max_batch_timeout` 5 s: up to 250 rows per consumer call.
  - `max_retries` 3, and `max_concurrency` 2, to be gentle with Neon.
  - The `-dlq` queue as the dead-letter queue.
- **Migration 0013:** the `imports` and `import_rows` tables, under row-level security on both tenant databases.

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context. That is why it is capped at 200,000 characters.

With MCP's File Uploads extension (an experimental draft), `bulk_import_orders` would change like this:
1. It would take an upload reference instead of `csv`.
2. The server would hand the client a pre-signed upload URL for Cloudflare R2, under a key built with the tenant helper, `org:<orgId>:imports:<importId>.csv`, and valid for a few minutes.
3. The client would send the file straight to R2.
4. The tool would queue just `{ tenant envelope, importId, r2Key }`, and the consumer would stream the file from R2 in chunks.

The size limit could then grow to millions of rows, and the bytes would never pass through the model.

## Tests

`npm test`: 213 tests in 20 files, all passing. New file `test/imports.test.ts`:
- **CSV reading:** quotes, embedded commas, `""`, CRLF and blank lines, keeping line numbers. Columns are accepted in any order; a missing or extra column (`org_id`), no rows, or more than 2,000 rows is refused.
- **End to end through the real local queue:** 7 rows give 3 imported and 4 failed (lines 4 to 7, each with its reason), and exactly 3 new orders. The latest import is the default for `get_import_status`.
- **Access:** a member gets 403. A member, another company's admin and a dedicated-tier admin all get "No import" for Alice's import id.
- **Idempotency:** the same message delivered twice gives 2 orders, not 4. A third run skips all 3 rows.
- **Removal mid-run (dedicated tier):** the import is `refused` ("no longer a member") and no order is made.
- **Demotion mid-run:** batch 1 (50 orders) runs; after the demotion, batch 2 is refused ("no longer an admin"). The total is exactly 50.
- **Tenant isolation:** Carol's envelope with Alice's import id is acknowledged and nothing is written in either company. Malformed bodies are acknowledged.
- **Retry:** an unbound dedicated database means the message is retried with `delaySeconds: 40` on its third attempt.
- **Dead-letter queue:** the rows that are left are marked failed and the import finishes.

## Setup (how to rebuild this step)

1. **Copy:** step 11's code. New D1 `learn-mcp-step-12-auth` and KV `learn-mcp-step-12-settings`.
2. **Queues:** `npx wrangler queues create learn-mcp-step-12-order-imports` and `npx wrangler queues create learn-mcp-step-12-order-imports-dlq`.
3. **Neon:** branch `step-12` from `step-11`. Then `npm run db:migrate -- --all --target=prod` (0013 on both databases), and `npm run db:connector -- --all --target=prod` for the Hyperdrive configs.
4. **Deploy:** `npm run deploy`, then `npx wrangler secret put BETTER_AUTH_SECRET`.

Gotcha: after moving `node_modules` from step 11, every test failed with "Module not found …\learn-mcp-new\dist\widgets\order-form.html". The cause was a stale `node_modules/.vitest-cache` holding step 11's paths. Deleting `node_modules/.vite*` and `node_modules/.vitest-cache` fixed it.

**Dashboard:** Cloudflare → **Storage & databases** → **Queues** → `learn-mcp-step-12-order-imports` shows the backlog, consumer and retries. `…-dlq` shows dead letters. The consumer's logs (`import_batch_done`, `import_refused`, `import_batch_retry`) are under Workers → `learn-mcp-step-12` → **Logs**.

## Sample CSV (two good rows, three bad ones)

```csv
order_date,customer,product,quantity
2026-03-01,Karachi Foods,Cooking Oil 1L,2
2026-03-02,Karachi Foods,Basmati Rice 5kg,1
2026-03-03,Nobody Traders,Cooking Oil 1L,1
2999-01-01,Karachi Foods,Cooking Oil 1L,1
2026-03-04,Karachi Foods,Cooking Oil 1L,lots
```

## Prompts to try (as an admin, in Claude and ChatGPT)

1. "Import these orders:" and paste the CSV above. The model should call `bulk_import_orders` and say the import has started.
2. "How is that import going?" Ask again until it has finished. Expect 2 imported and 3 failed: line 4 (no such customer), line 5 (a future date) and line 6 (a quantity that isn't a number).
3. As a member: "Import this CSV …". It should be refused (403).

## Screenshots

Claude screenshots retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 7 Dec 2026.

- `claude-import.png`: a bulk import of the five-row sample CSV: two orders went in and three were rejected with a reason each (no such customer, a future date, a quantity that isn't a number).
- `claude.png`: `get_import_status` for the same import: 5 rows, 2 done, 3 failed with their reasons, none still waiting, finished.
- `chatgpt.png`: ChatGPT listing the five most recent orders in the orders widget, and checking whether any bulk imports are on record.

## Reflection

- What I learned: A queue lets the server do slow work in the background: the tool starts the import and answers at once, and the rows are saved later in small batches. Each bad row is recorded with a reason and the good rows still go in.
- What was hard and how I got past it: A queue can deliver the same message twice. I record the result of every row with the order it made, in one transaction, so a repeated message skips rows that are already done. Before each batch I also check that the user is still an admin.
- What I will learn next on my own: Today the CSV text goes through the chat. I want to learn about file uploads in MCP, so a big file can go straight to the server.
