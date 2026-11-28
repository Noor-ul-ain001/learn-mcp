-- 0010: HNSW indexes for search by meaning (book lesson 19.15, field guide F4).
-- At this size (tens of passages per company) Postgres still reads the few rows of one company directly,
-- which is faster than any index. The index starts to matter around tens of thousands of passages, when
-- reading every row for each question gets slow. It is approximate (it may miss a near neighbour), so the
-- retrieval question set should be re-run whenever the data grows a lot. vector_cosine_ops matches the
-- <=> (cosine distance) operator the queries use.

CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);
