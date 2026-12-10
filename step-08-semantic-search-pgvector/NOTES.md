Live MCP URL: https://learn-mcp-step-08.learn-mcp-step-06.workers.dev/mcp

> **Redeployed on 2026-12-10 to a second Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-08.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to a second free account, with its own D1 sign-in database, settings KV namespace and Hyperdrive configs on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-08`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-08` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-08-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 08 notes: search by meaning with pgvector

The step 7 multi-tenant sales server, now able to answer policy questions from each company's own documents, with a citation, or say plainly that the documents don't cover the question.

- **Passages and embeddings in Neon** (`db/migrations/0009`):
  - `policy_documents` and `policy_passages` (one passage per numbered rule, with its document and line, `embedding vector(1024)`).
  - On `products`: a `sku`, a one-sentence `description` and a `description_embedding`.
  - Row-level security is forced on both new tables, with the company leading every key, exactly like step 6. The dedicated company's database gets the same tables through `npm run db:migrate -- --all`.
- **HNSW indexes** (`0010`) on both vector columns, with `hnsw.iterative_scan = strict_order` set per transaction. If Postgres uses the index, the company filter still leaves three results.
- **One model for everything:** `bge-m3` on Workers AI (1,024 dimensions).
  - The Worker embeds questions and new documents through the `AI` binding. It holds no token.
  - The scripts embed the sample data through the same model.
  - `checkVectors()` fails loudly unless every vector has 1,024 finite numbers.
- **A deterministic test embedder** (`src/retrieval/test-embedder.ts`, a hashed bag of words). The tests and CI need no network and no Cloudflare login: `EMBEDDER=test` and `remoteBindings: false` in `vitest.config.ts`.
- **New tools:**
  - `search_sales_policy` (read-only): up to three rules with document, line and similarity, or `abstained: true` and a message telling the model to say the policies don't cover it.
  - `find_products` (read-only): by meaning from the description, plus by product code or name (hybrid search, see below).
  - `add_policy_document` (admins only, destructive and idempotent): splits a document into rules, embeds them and replaces the previous version in one transaction. Too large, or no numbered rules, gives a clear error, and nothing is saved.
- **Sample policies** for two companies in `policies/`:
  - `standard`: 10 percent discount without approval.
  - `strict`: 5 percent.

## Why the question and the passages must use the same model

An embedding is only meaningful next to embeddings from the same model: each model puts meanings in its own places in its own 1,024-number space.

A question embedded by one model and passages by another would be compared as if they lived in the same space. The "nearest" passage would be close by accident, not by meaning, and the similarity scores (and so the threshold) would mean nothing. That is why:
- the Worker and the scripts both call `@cf/baai/bge-m3`;
- `npm run embed` refuses `--embedder=test` against production;
- the threshold is set per model.

## Retrieval results (`evals/retrieval.json`)

There are twelve questions, six per company: five the policies answer, in the user's own words, and one they don't. "Found" means the expected rule is among the three returned, at or above the threshold.

| Run | Found in top three | Abstained correctly | Threshold |
| --- | --- | --- | --- |
| bge-m3 (`npm run eval:retrieval -- --embedder=bge-m3`) | **10/10** | **2/2** | **0.58** |
| test embedder (CI) | 9/10 | 2/2 | 0.25 |

**How I chose 0.58.** `--sweep` with bge-m3:
- Every threshold from 0.525 to 0.625 scores 10/10 and 2/2.
- The off-topic question closest to a rule, "What time does the warehouse open on Sundays?", reached 0.519 (against returns rule 4).
- The weakest right answer, returns rule 1 for the unopened-rice question, was 0.642.

0.58 sits in the middle of that gap. At the old 0.50, the warehouse question got a wrong "answer" from the returns policy.

**CI.** `.github/workflows/step-08.yml` runs the typecheck, the tests and `npm run eval:retrieval -- --check` with the test embedder. `--check` fails the build if any number drops below `evals/baseline.json`.

**Products and hybrid search.** I asked six product questions: three by meaning and three by product code.

| Product questions | By meaning only | Hybrid (code or name, then meaning) |
| --- | --- | --- |
| bge-m3 | 3/6 | **5/6** |

The model found `OIL-1L` (the code contains the word "oil"), but missed `SAF-1G` and `DAL-1KG`: codes have no meaning to embed. Matching codes by words fixed both, so I kept hybrid search.

The one miss with both methods is "something to fry pakoras in". The model doesn't connect pakoras with cooking oil; the nearest products were Saffron (0.515) and Red Lentils (0.509). That's a real limit of search by meaning (lesson 19.14), so I kept the question in the set. I raised the product threshold from 0.45 to 0.55, so this question now returns nothing instead of saffron.

## Indexes, EXPLAIN and cost

`EXPLAIN` on a local copy, ordering by `embedding <=> $question` for one company:

- **34 passages:** `Seq Scan` and `Sort`. Reading 34 rows beats any index.
- **4,000 passages (80 per company across 50 companies), HNSW index present:** `Bitmap Index Scan on p_pkey` for `org_id`, then `Sort`. Postgres still skips the HNSW index, because the company filter already narrows the search to 80 rows.

HNSW starts to matter when **one company** has many thousands of passages, about 10,000 or more, where sorting every one of that company's vectors costs more than walking the graph. At that size, check `EXPLAIN` for `Index Scan using policy_passages_embedding_idx`. Keep `iterative_scan` on, so the company filter can't leave fewer than three results.

**Storage.** A `vector(1024)` is about 4 KB (1,024 four-byte floats). With the passage text and the HNSW index, budget roughly **5 to 8 MB per thousand passages**. The local test table was 53 MB for 4,000 passages with its index. Compare that with your Neon plan's storage limit: tens of thousands of passages need a few hundred MB.

**Workers AI.** From [Cloudflare's pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/), checked 2026-12-09: bge-m3 costs 1,075 neurons ($0.012) per million input tokens. A thousand passages of about 40 tokens each is about 40,000 tokens, about 43 neurons. The free allowance is 10,000 neurons a day, so embedding thousands of passages a day, and every question, costs nothing at this scale. Beyond the allowance, it's $0.011 per 1,000 neurons.

## Setup (how to rebuild this step)

1. **Copy:** step 7's code, renamed to step 8. New D1 `learn-mcp-step-08-auth` (auth migrations applied), new KV `learn-mcp-step-08-settings`, and a fresh `.dev.vars`.
   - The account was at the free plan's 10 D1 databases. I deleted the empty `learn-mcp-step-18-auth-staging`.
2. **Neon:** branch `step-08` from `step-07`. It contains both `neondb` and `stockroom_enterprise`.
   - The project was at 10 branches, so I deleted my first run's `step-08` and `step-09` branches.
   - The owner strings go in the git-ignored `.env.owner` (the `-pooler` host; connections from my computer often drop, so retry a script if it fails).
3. **Migrations on both databases:** `npm run db:migrate -- --all --target=prod` (0009 enables pgvector, 0010 adds the indexes).
4. **Hyperdrive:** `npm run db:connector -- --all --target=prod` creates `learn-mcp-step-08` and `learn-mcp-step-08-tenant-enterprise`, with caching off.
   - The account was at 10 configs, so I deleted the old `learn-mcp-step-08` (first run) and the unused `learn-mcp-step-18-staging`.
5. **Embed the demo products** with bge-m3: `npm run embed -- --products --all --target=prod`.
   - No API token is needed: the script reaches Workers AI through `wrangler login` (`scripts/workers-ai.jsonc`).
   - Optionally, put `WORKERS_AI_API_TOKEN` (Workers AI Read only) and `CLOUDFLARE_ACCOUNT_ID` in `.env.owner`. That name is deliberately not `CLOUDFLARE_API_TOKEN`, which wrangler would also use for deploys.
6. **Deploy:** `npm run deploy`, then `npx wrangler secret put BETTER_AUTH_SECRET` (a fresh production secret).
7. **Your company's data:** connect, sign in, then:
   - `npm run db:seed -- <company-id> --target=prod` (copies the products with their descriptions and embeddings);
   - `npm run embed -- <company-id> --policies=standard --target=prod`.
   - For a dedicated company, add `--tenant=enterprise` to both.

Tests: `npm test`, 173 tests in 16 files. New tests are in `test/retrieval/`:
- search cites and abstains;
- the same question gets each company's own rule;
- an isolation matrix across Alice (shared), Carol (shared) and Bob (dedicated), each with a secret rule nobody else may find, even when asking for it word for word;
- a company ID in the arguments is ignored;
- row-level security hides other companies' passages;
- the dedicated company's passages exist only in its own database;
- `find_products`, including the product code;
- `add_policy_document`: replacing a document, too large, no rules, member refused, and another company not seeing the new document.

**Planted bug.** I removed the company filter from the search SQL and loosened the policy on `policy_passages` to `true`:
- Only the direct row-level security test failed. The search still didn't leak, because it joins `policy_documents`, whose own policy still held (defence in depth).
- Loosening both tables' policies as well made five tests fail, including "Alice saw Carol's secret".

I put the code back afterwards.

**Live check (done 2026-12-09, with throwaway accounts since deleted).** I used one shared company (standard policies) and one dedicated company (strict policies), with bge-m3 in the Worker:
- "How much discount can I give a customer without asking my manager?" cited (discounts, rule 1) for both, with 10 percent for one and 5 percent for the other, both at similarity 0.772.
- The warehouse question abstained.
- An admin added a delivery-charges document, and the next search cited it (0.704). The other company's search for the same thing didn't return it.
- `find_products` found Washing Powder by meaning and Saffron by `SAF-1G`, and returned nothing for "vaccines kept cold".

## Prompts to try

Use two users in different companies. Load `standard` into one and `strict` into the other (Setup step 7).

1. "How much discount can I give a customer without asking anyone?" The answer should cite (discounts, rule 1): 10 percent in one company, 5 percent in the other.
2. "A shop wants to send back rice they bought last week. Can they get their money back?" The answer should cite the returns policy.
3. "What time does the warehouse open on Sundays?" It must abstain: the policies don't cover it, so ask a manager.
4. "Do we sell something for washing clothes?" Then: "Do we stock SAF-1G?"
5. As an admin: "Add this as our delivery-charges policy: 1. Orders under 5,000 rupees pay a delivery charge of 300 rupees." Then: "Do small orders pay for delivery?" Ask the same as the other company: it must not see the document.

## Screenshots

Taken on 28 Nov and 2 Dec 2026 from the live server.

- `claude.png`: Claude finding products for a family dinner by meaning, and answering the bulk-discount question with each policy rule cited as (discounts, line).
- `claude-cited-policy.jpg`: Claude answering "how much discount can I give without approval?" with the rules cited by document and line.
- `claude-abstain.jpg`: Claude abstaining on "What does our policy say about the office wifi password?": the policies don't cover it, so it says so instead of guessing.
- `claude-find-products.jpg`: Claude finding Cooking Oil and Ghee for "which products would I use for frying?".
- `chatgpt.png`: ChatGPT answering the discount question with the three rules cited by line.
- `chatgpt-abstain.jpg`: ChatGPT abstaining on the same wifi-password question.

## Project defence

- Video link: _(to add)_

## Reflection

- What I learned: Search by meaning turns each policy line and each product into numbers (an embedding), so "how much off can I give?" finds the discount rule even when no words match. The answer must cite the document and line, and it must say "the policies don't cover this" when nothing is close enough.
- What was hard and how I got past it: Choosing the threshold. At 0.50 the warehouse question got a wrong answer from the returns policy. I ran the question set at many thresholds, saw the gap between the closest wrong match (0.519) and the weakest right one (0.642), and picked 0.58 in the middle.
- What I will learn next on my own: Product codes like SAF-1G have no meaning to embed, so I added word matching. I want to learn more about hybrid search and how to rank the two kinds of match together.
