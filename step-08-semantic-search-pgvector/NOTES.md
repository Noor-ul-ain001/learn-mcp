# Step 08 Notes: Search by meaning with pgvector

**Live MCP URL:** https://learn-mcp-step-08.awaismudasir10.workers.dev/mcp

**Project defence video:** _(add the link here after recording; milestone 2 ends at this step)_

## Setup

| Piece | What |
|---|---|
| Neon branches (project `step5`) | `step-07` → `step-08` (production) → `step-08-dev` (local dev and tests). Each branch has both databases: `neondb` (shared) and `stockroom_enterprise` |
| Hyperdrive | `learn-mcp-step-08` → `step-08/neondb`, `learn-mcp-step-08-tenant-db-enterprise` → `step-08/stockroom_enterprise`, both as `stockroom_app`, caching off |
| KV | `learn-mcp-step-08-cache`, bound as `CACHE` |
| Workers AI | `AI` binding, model `@cf/baai/bge-m3` (1,024 numbers per vector) |
| Auth | Shares the step 4 D1, so the Worker uses the same `BETTER_AUTH_SECRET` |

```bash
npm run migrate:all                 # 0009 pgvector + tables, 0010 HNSW indexes, on every tenant database
npm run embed                       # sample policies + product descriptions into NOOR (shared) and sara (enterprise)
npm run eval:retrieval              # question set with the real model (needs `wrangler login`)
npm run eval:retrieval -- --embedder=test   # the same offline (CI)
npm run eval:retrieval -- --sweep   # try thresholds
npm run explain:search -- <orgId>   # EXPLAIN of the search query, as the connector role
```

## What was built

- **Migration `0009_pgvector.sql`:** `CREATE EXTENSION vector`; `policy_documents (org_id, document_id, title)` and `policy_passages (org_id, document_id, line, content, embedding vector(1024))` with the company in every key (passages point at their document through `(org_id, document_id)`); `products.description` and `products.description_embedding vector(1024)`. RLS `ENABLE` + `FORCE` on both new tables with the step 6 policy (`USING` and `WITH CHECK` on `app.tenant_id`).
- **`src/vectors.ts`:** `assertVectors` (fails unless every vector has 1,024 finite numbers), the offline test embedder, `splitRules` (one passage per numbered rule, the rule number is the line), `passageText` ("title: rule", used everywhere passages are embedded), thresholds.
- **`src/embed.ts`:** `embed()` through the Worker's `AI` binding, or the test embedder when `EMBEDDER=test` (set only in `vitest.config.ts`).
- **Tools:**
  - `search_sales_policy` (read-only): embeds the question, takes the three nearest passages of the signed-in company inside `forTenant` (RLS + `WHERE org_id`), and returns those above the threshold with document, line and similarity, or `abstained: true` with a message telling the model to say the policies don't cover it.
  - `find_products` (read-only): nearest products by description, for the company only.
  - `add_policy_document` (admin only, `destructiveHint: true`, `idempotentHint: true`): splits into rules, embeds, and replaces the previous version of that document in one transaction. Refuses members (403), documents over 20,000 characters or 100 rules, duplicate rule numbers and bad ids.
- **Sample policies** (`policies/policies.ts`): discounts, returns and credit terms for two policy sets. NOOR's company (shared) gets "north" (reps may give **10%**), sara's company (enterprise) gets "south" (**5%**). `policies/companies.ts` maps them to the real companies.
- **Why the question and the passages must use the same model:** each model places text in its own 1,024-dimensional space. A bge-m3 vector and a vector from another model are not comparable, so their cosine similarity would be meaningless. The same rule holds for the test embedder, which is why the threshold is chosen per embedder.

## Retrieval results (`evals/retrieval.json`, 12 questions: 5 answerable + 1 off-topic per company)

| Embedder | Threshold | Found in top 3 | Correct abstentions | False abstentions |
|---|---|---|---|---|
| bge-m3 (real) | **0.55** | 10 / 10 (100%) | 2 / 2 (100%) | 0 |
| test (CI) | 0.20 | 10 / 10 (100%) | 2 / 2 (100%) | 0 |

**Choosing the threshold (bge-m3 sweep):** every threshold from 0.40 to 0.70 scored 100% on both numbers. Off-topic questions topped out at 0.365 (wifi password) and 0.331 (cricket); the lowest correct answer was 0.701. I chose **0.55**, the middle of that gap, to leave room on both sides. At 0.75 six answerable questions wrongly abstain; at 0.35 one off-topic question gets a wrong answer.

Both baselines are in `evals/baseline.json`. CI (`.github/workflows/step-08-retrieval.yml`) runs the set with the test embedder on every push to step 8 and fails if either number drops; `test/search.test.ts` checks the same inside `npm test`.

**Search by words vs by meaning:** the product questions in this catalogue are about what a product is for ("something for frying", "what do I need for roti"), not product codes, and the question set already scores 100% by meaning, so hybrid search was not added. If product codes (SKUs) are added later, a `WHERE name ILIKE` or full-text match beside the vector search is the next thing to measure.

## Indexes and cost

**EXPLAIN** (`npm run explain:search -- <orgId>`, as `stockroom_app` with the company set): with 15 passages for the company, Postgres reads the company's rows (bitmap or seq scan, filtered by RLS and `org_id`) and sorts them by distance (`top-N heapsort`). The HNSW indexes from `0010` exist but are **not used** at this size, because reading 15 rows is cheaper. They start to pay off around tens of thousands of passages. HNSW is approximate, so re-run the question set when the data grows.

**Storage per 1,000 passages (estimate):** a `vector(1024)` is 4 bytes × 1,024 + 8 ≈ 4.1 KB, plus about 0.2 KB of text and row overhead ≈ 4.3 MB of table, plus roughly the same again for the HNSW index ≈ **8–9 MB per 1,000 passages**.

**Workers AI per 1,000 passages (estimate):** a rule is about 30–50 tokens, so embedding 1,000 passages is about 40,000 input tokens, plus one short embedding per search. For bge-m3 that is a fraction of a cent, well inside the Workers AI free daily allowance. Check the current price on the [Workers AI pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/).

## Tests

`npm test`: 127 tests pass (6 + 1 files; the app-layer data matrix: 23 passed, 25 skipped). Everything from step 7 plus `test/search.test.ts` (13 tests): splitting, the test embedder, `assertVectors`, the question set against its baseline, citing (document, line), abstaining, the same question getting each company's own rule (10% vs 5%) and never the other's, a company with no documents abstaining, replacing a document, admin-only and size checks, `find_products` scoped to the company, and a no-`WHERE` query on the new tables under forced RLS in both databases.

**Tenant isolation:** passages and embeddings are in the same databases under forced RLS (shared tables for NOOR, sara's own enterprise database), every query also has `WHERE org_id = $1`, and `test/search.test.ts` proves one company's search never returns another company's passage.

## Screenshots (live, NOOR's company, shared tier)

- `claude.jpg`: "How much discount can I give without approval?" answered as up to 10%, citing (discounts, 1), (discounts, 2) and (discounts, 3).
- `claude-abstain.jpg`: "the office wifi password" gets "The policies don't cover this."
- `claude-find-products.jpg`: "Which products for frying?" finds Cooking Oil 1L and Ghee 1kg by meaning.
- `chatgpt.jpg` and `chatgpt-abstain.jpg`: the same cited answer and abstention in ChatGPT.

sara's company (enterprise) asks the same discount question and gets 5% (tested in `test/search.test.ts`; live screenshot not taken).

## Progress

- [x] 1. Copied step 7, new Neon branches, Hyperdrive, KV
- [x] 2. Plan (above)
- [x] 3. pgvector migration with forced RLS, applied to every tenant database
- [x] 4. `embed()` with bge-m3, test embedder, two companies' policies, `npm run embed`
- [x] 5. `search_sales_policy` (cites or abstains), `find_products`, cross-company test
- [x] 6. `add_policy_document` (admin)
- [x] 7. Question set, `npm run eval:retrieval`, threshold 0.55, CI
- [x] 8. EXPLAIN, HNSW indexes, cost estimate, deploy
