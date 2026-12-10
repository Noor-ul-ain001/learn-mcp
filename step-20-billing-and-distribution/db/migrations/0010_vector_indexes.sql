-- 0010: HNSW indexes for search by meaning (book lesson 19.14).
--
-- Without an index, a search compares the question with every passage of
-- the company (an exact scan). At this size (tens of passages per company)
-- that is faster than any index, and `EXPLAIN` shows Postgres choosing the
-- scan even with these indexes present. They start to matter at tens of
-- thousands of passages, where a scan reads every 4 KB vector.
--
-- HNSW is approximate: a graph of near neighbours it walks instead of
-- reading every row, trading a little recall for speed. vector_cosine_ops
-- matches the `<=>` (cosine distance) the search queries order by; an index
-- built for another distance would never be used.
--
-- One catch with row-level security and a company filter: the index walks
-- the nearest vectors of EVERY company and the filter throws away other
-- companies' rows afterwards, which can leave fewer than three results. The
-- search (src/retrieval/search.ts) sets hnsw.iterative_scan to strict_order
-- for its transaction (pgvector 0.8+), so the walk continues until it has
-- enough rows of this company, still nearest first. NOTES.md shows EXPLAIN.

create index if not exists policy_passages_embedding_idx
  on policy_passages using hnsw (embedding vector_cosine_ops);

create index if not exists products_description_embedding_idx
  on products using hnsw (description_embedding vector_cosine_ops);
