import { toPgVector } from "./vectors.ts";
import type { Passage } from "./passages.ts";

// The SQL of search by meaning, written once and used by the tools (inside
// forTenant's transaction), by `npm run embed` and by `npm run eval:retrieval`,
// so the eval measures exactly the query the server runs.
//
// Every query takes the company as $1 and filters on it, AND runs inside a
// transaction with app.tenant_id set, so row-level security filters it too.
// The company always comes from the verified token, never from tool input.

/** Runs one parameterised statement and returns its rows. */
export type Query = <Row extends Record<string, unknown>>(sql: string, params: unknown[]) => Promise<Row[]>;

export interface FoundPassage {
  document_id: string;
  title: string;
  line: number;
  content: string;
  /** 1 - cosine distance: 1 is the same meaning, 0 is unrelated. */
  similarity: number;
}

// `<=>` is pgvector's cosine distance (0 = same direction). Ordering by the
// distance itself, not by the similarity, is what lets an HNSW index answer
// the query (migration 0010).
const SEARCH_PASSAGES = `
  select p.document_id, d.title, p.line, p.content,
         (1 - (p.embedding <=> $2::vector))::float8 as similarity
  from policy_passages p
  join policy_documents d on d.org_id = p.org_id and d.document_id = p.document_id
  where p.org_id = $1
  order by p.embedding <=> $2::vector
  limit $3`;

/**
 * If Postgres uses an HNSW index (migration 0010), it walks the nearest
 * vectors of every company and row-level security drops the others' rows
 * afterwards, which could leave fewer than `limit`. iterative_scan makes the
 * walk carry on until it has enough of this company's rows, nearest first.
 * Local to the transaction, like the company setting.
 */
async function scanUntilEnough(query: Query): Promise<void> {
  await query("select set_config('hnsw.iterative_scan', 'strict_order', true)", []);
}

/** The `limit` nearest passages of one company, nearest first, with no threshold applied. */
export async function nearestPassages(query: Query, orgId: string, embedding: number[], limit = 3): Promise<FoundPassage[]> {
  await scanUntilEnough(query);
  return query<FoundPassage & Record<string, unknown>>(SEARCH_PASSAGES, [orgId, toPgVector(embedding), limit]);
}

/** Keeps only passages at or above the threshold. An empty result means: abstain. */
export function aboveThreshold<T extends { similarity: number }>(found: T[], threshold: number): T[] {
  return found.filter((p) => p.similarity >= threshold);
}

export interface FoundProduct {
  name: string;
  sku: string | null;
  description: string;
  list_price: number;
  /** Null when the product was found by its code or name, not by meaning. */
  similarity: number | null;
  matched_by: "code or name" | "meaning";
}

// Search by words: an exact product code ("OIL-1L") or a name containing the
// whole query. Embeddings are poor at codes, so this runs beside the search
// by meaning (hybrid search, NOTES.md has the measurement).
const PRODUCTS_BY_WORDS = `
  select name, sku, description, list_price::float8 as list_price
  from products
  where org_id = $1 and description is not null
    and (upper(sku) = any($2::text[]) or name ilike '%' || $3 || '%')
  order by name
  limit $4`;

const PRODUCTS_BY_MEANING = `
  select name, sku, description, list_price::float8 as list_price,
         (1 - (description_embedding <=> $2::vector))::float8 as similarity
  from products
  where org_id = $1 and description_embedding is not null
  order by description_embedding <=> $2::vector
  limit $3`;

/** Words in the query that look like product codes: OIL-1L, ATTA-10KG. */
export function productCodes(text: string): string[] {
  return [...new Set(text.toUpperCase().match(/\b[A-Z0-9]+(?:-[A-Z0-9]+)+\b/g) ?? [])];
}

/** Products by code or name, then by meaning above the threshold; each product once. */
export async function findProducts(
  query: Query,
  orgId: string,
  text: string,
  embedding: number[],
  threshold: number,
  options: { limit?: number; byWords?: boolean } = {},
): Promise<FoundProduct[]> {
  const limit = options.limit ?? 5;
  const byWords =
    options.byWords === false
      ? []
      : (await query<Omit<FoundProduct, "similarity" | "matched_by">>(PRODUCTS_BY_WORDS, [orgId, productCodes(text), text.trim().replace(/[\\%_]/g, "\\$&"), limit])).map(
          (p) => ({ ...p, similarity: null, matched_by: "code or name" as const }),
        );
  await scanUntilEnough(query);
  const byMeaning = aboveThreshold(
    await query<Omit<FoundProduct, "matched_by"> & { similarity: number }>(PRODUCTS_BY_MEANING, [orgId, toPgVector(embedding), limit]),
    threshold,
  ).map((p) => ({ ...p, matched_by: "meaning" as const }));
  const seen = new Set<string>();
  return [...byWords, ...byMeaning].filter((p) => !seen.has(p.name) && seen.add(p.name)).slice(0, limit);
}

/**
 * Replaces one policy document of one company with a new version: the
 * document row is upserted (version + 1) and its passages deleted and
 * re-inserted. Call it inside ONE transaction, so a search never sees half
 * an old document and half a new one. Returns the new version number.
 */
export async function replaceDocument(
  query: Query,
  orgId: string,
  doc: { documentId: string; title: string; passages: Passage[]; embeddings: number[][] },
  updatedBy: string,
): Promise<number> {
  const [row] = await query<{ version: number }>(
    `insert into policy_documents (org_id, document_id, title, updated_by)
     values ($1, $2, $3, $4)
     on conflict (org_id, document_id)
     do update set title = excluded.title, version = policy_documents.version + 1,
                   updated_at = now(), updated_by = excluded.updated_by
     returning version`,
    [orgId, doc.documentId, doc.title, updatedBy],
  );
  await query("delete from policy_passages where org_id = $1 and document_id = $2", [orgId, doc.documentId]);
  for (const [i, p] of doc.passages.entries()) {
    await query(
      "insert into policy_passages (org_id, document_id, line, content, embedding) values ($1, $2, $3, $4, $5::vector)",
      [orgId, doc.documentId, p.line, p.content, toPgVector(doc.embeddings[i]!)],
    );
  }
  return row!.version;
}
