# Step 08 Notes: Search by meaning with pgvector

**Live MCP URL:** https://learn-mcp-step-08.awaismudasir10.workers.dev/mcp

**Project defence video:** _(I will add the link here after recording it, because milestone 2 ends at this step)_

## How I set it up

| Piece | What it is |
|---|---|
| Neon branches (project `step5`) | `step-07` → `step-08` (production) → `step-08-dev` (local development and tests). Each branch has both databases, `neondb` (shared) and `stockroom_enterprise` |
| Hyperdrive | `learn-mcp-step-08` points at `step-08/neondb` and `learn-mcp-step-08-tenant-db-enterprise` at `step-08/stockroom_enterprise`, both as `stockroom_app` with caching off |
| KV | `learn-mcp-step-08-cache`, bound as `CACHE` |
| Workers AI | The `AI` binding with the model `@cf/baai/bge-m3`, which gives 1,024 numbers per vector |
| Auth | Shares the step 4 D1, so the Worker uses the same `BETTER_AUTH_SECRET` |

```bash
npm run migrate:all                 # 0009 pgvector + tables, 0010 HNSW indexes, on every tenant database
npm run embed                       # sample policies + product descriptions into NOOR (shared) and sara (enterprise)
npm run eval:retrieval              # question set with the real model (needs `wrangler login`)
npm run eval:retrieval -- --embedder=test   # the same offline (CI)
npm run eval:retrieval -- --sweep   # try thresholds
npm run explain:search -- <orgId>   # EXPLAIN of the search query, as the connector role
```

## What I built

**Migration `0009_pgvector.sql`.** It runs `CREATE EXTENSION vector` and creates `policy_documents (org_id, document_id, title)` and `policy_passages (org_id, document_id, line, content, embedding vector(1024))`, with the company in every key, so passages point at their document through `(org_id, document_id)`. It also adds `products.description` and `products.description_embedding vector(1024)`. Both new tables have row level security turned on and forced, with the step 6 policy (`USING` and `WITH CHECK` on `app.tenant_id`).

**`src/vectors.ts`.** This holds `assertVectors`, which fails unless every vector has 1,024 finite numbers, the offline test embedder, `splitRules`, which makes one passage per numbered rule and uses the rule number as the line, `passageText` ("title: rule", used everywhere passages are embedded) and the thresholds.

**`src/embed.ts`.** `embed()` goes through the Worker's `AI` binding, or uses the test embedder when `EMBEDDER=test`, which is set only in `vitest.config.ts`.

**My tools.** `search_sales_policy` is read only. It embeds the question, takes the three nearest passages of the signed in company inside `forTenant` (row level security plus `WHERE org_id`), and returns the ones above the threshold with their document, line and similarity. Otherwise it returns `abstained: true` with a message telling the model to say the policies do not cover it. `find_products` is also read only and finds the nearest products by description, for the caller's company only. `add_policy_document` is for admins only (`destructiveHint: true`, `idempotentHint: true`). It splits a document into rules, embeds them, and replaces the earlier version of that document in one transaction. It refuses members (403), documents over 20,000 characters or 100 rules, duplicate rule numbers and bad ids.

**Sample policies** (`policies/policies.ts`) cover discounts, returns and credit terms for two policy sets. NOOR's company (shared) gets "north", where reps may give **10%**, and sara's company (enterprise) gets "south", where they may give **5%**. `policies/companies.ts` maps them to the real companies.

**Why the question and the passages must use the same model.** Each model places text in its own 1,024 dimensional space. A bge-m3 vector and a vector from another model cannot be compared, so their cosine similarity would mean nothing. The same is true of the test embedder, which is why I choose the threshold separately for each embedder.

## My retrieval results (`evals/retrieval.json`: 12 questions, 5 answerable and 1 off topic per company)

| Embedder | Threshold | Found in top 3 | Correct abstentions | False abstentions |
|---|---|---|---|---|
| bge-m3 (real) | **0.55** | 10 / 10 (100%) | 2 / 2 (100%) | 0 |
| test (CI) | 0.20 | 10 / 10 (100%) | 2 / 2 (100%) | 0 |

**How I chose the threshold (bge-m3 sweep).** Every threshold from 0.40 to 0.70 scored 100% on both numbers. The off topic questions topped out at 0.365 (wifi password) and 0.331 (cricket), and the lowest correct answer was 0.701. I chose **0.55**, the middle of that gap, to leave room on both sides. At 0.75, six answerable questions wrongly abstain, and at 0.35, one off topic question gets a wrong answer.

Both baselines are in `evals/baseline.json`. CI (`.github/workflows/step-08-retrieval.yml`) runs the set with the test embedder on every push to step 8 and fails if either number drops, and `test/search.test.ts` checks the same thing inside `npm test`.

**Search by words or by meaning.** The product questions in this catalogue are about what a product is for ("something for frying", "what do I need for roti"), not product codes, and the question set already scores 100% by meaning, so I did not add hybrid search. If product codes (SKUs) are added later, the next thing I would measure is a `WHERE name ILIKE` or full text match beside the vector search.

## Indexes and cost

**EXPLAIN** (`npm run explain:search -- <orgId>`, run as `stockroom_app` with the company set). With 15 passages for the company, Postgres reads the company's rows with a bitmap or sequential scan, filtered by row level security and `org_id`, and sorts them by distance (`top-N heapsort`). The HNSW indexes from `0010` exist but are **not used** at this size, because reading 15 rows is cheaper. They start to pay off at around tens of thousands of passages. HNSW is approximate, so I should run the question set again when the data grows.

**Storage per 1,000 passages (my estimate).** A `vector(1024)` takes 4 bytes × 1,024 + 8, about 4.1 KB, plus about 0.2 KB of text and row overhead, so about 4.3 MB of table. The HNSW index adds roughly the same again, for about **8 to 9 MB per 1,000 passages**.

**Workers AI per 1,000 passages (my estimate).** A rule is about 30 to 50 tokens, so embedding 1,000 passages is about 40,000 input tokens, plus one short embedding per search. For bge-m3 that costs a fraction of a cent, well inside the Workers AI free daily allowance. The current price is on the [Workers AI pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/).

## What my tests prove

`npm test` passes 127 tests (6 plus 1 files, and in the app layer data matrix 23 pass and 25 are skipped). That is everything from step 7 plus `test/search.test.ts`, with 13 tests. They cover splitting, the test embedder, `assertVectors`, the question set against its baseline, citing by document and line, abstaining, the same question getting each company's own rule (10% against 5%) and never the other's, a company with no documents abstaining, replacing a document, the admin and size checks, `find_products` staying inside the company, and a query with no `WHERE` on the new tables under forced row level security in both databases.

**Tenant isolation.** Passages and embeddings live in the same databases under forced row level security: the shared tables for NOOR and sara's own enterprise database. Every query also has `WHERE org_id = $1`, and `test/search.test.ts` proves one company's search never returns another company's passage.

## My screenshots (live, NOOR's company on the shared tier)

`claude.jpg` shows "How much discount can I give without approval?" answered as up to 10%, citing (discounts, 1), (discounts, 2) and (discounts, 3). `claude-abstain.jpg` shows "the office wifi password" getting "The policies don't cover this." `claude-find-products.jpg` shows "Which products for frying?" finding Cooking Oil 1L and Ghee 1kg by meaning. `chatgpt.jpg` and `chatgpt-abstain.jpg` show the same cited answer and abstention in ChatGPT.

sara's company on the enterprise tier gets 5% for the same discount question. I tested that in `test/search.test.ts` but did not take a live screenshot of it.

## What I built, in order

I copied step 7 and made new Neon branches, Hyperdrive configs and KV. I planned the work, then wrote the pgvector migration with forced row level security and applied it to every tenant database. Next I wrote `embed()` with bge-m3, the test embedder, the two companies' policies and `npm run embed`. Then I built `search_sales_policy`, which cites or abstains, and `find_products`, with a cross company test, followed by `add_policy_document` for admins. After that I built the question set, `npm run eval:retrieval`, the 0.55 threshold and CI. Last, I ran EXPLAIN, added the HNSW indexes, estimated the cost and deployed.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
