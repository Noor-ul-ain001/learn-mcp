import type { Client } from "pg";
import { toSqlVector, type Passage } from "./vectors";

// Search by meaning ki queries. Har function forTenant (step 6) ke andar chalta hai: company transaction mein
// set hai, RLS har row chhaanta hai, aur queries mein phir bhi WHERE org_id = $1 (doosri deewar).
// "<=>" pgvector ka cosine distance hai (0 = ek hi simt); similarity = 1 - distance.

export type PolicyHit = { document: string; title: string; line: number; text: string; similarity: number };

export async function nearestPassages(db: Client, orgId: string, vector: number[], limit = 3): Promise<PolicyHit[]> {
  const { rows } = await db.query<{ document_id: string; title: string; line: number; content: string; similarity: number }>(
    `SELECT p.document_id, d.title, p.line, p.content, 1 - (p.embedding <=> $2::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1
      ORDER BY p.embedding <=> $2::vector
      LIMIT $3`,
    [orgId, toSqlVector(vector), limit],
  );
  return rows.map((r) => ({ document: r.document_id, title: r.title, line: r.line, text: r.content, similarity: round(r.similarity) }));
}

export type ProductHit = { product: string; category: string; listPrice: number; description: string; similarity: number };

export async function nearestProducts(db: Client, orgId: string, vector: number[], limit: number): Promise<ProductHit[]> {
  const { rows } = await db.query<{ name: string; category: string; list_price: string; description: string; similarity: number }>(
    `SELECT p.name, c.name AS category, p.list_price, p.description, 1 - (p.description_embedding <=> $2::vector) AS similarity
       FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $3`,
    [orgId, toSqlVector(vector), limit],
  );
  return rows.map((r) => ({ product: r.name, category: r.category, listPrice: Number(r.list_price), description: r.description, similarity: round(r.similarity) }));
}

/**
 * Document ka naya version: purana document (aur cascade se us ke passages) mitao, naya likho. Caller
 * forTenant ke transaction mein hai, is liye sab ek saath hota hai ya kuch bhi nahi.
 */
export async function replaceDocument(
  db: Client,
  orgId: string,
  doc: { documentId: string; title: string; updatedBy: string | null },
  passages: Passage[],
  vectors: number[][],
): Promise<{ replaced: boolean }> {
  const old = await db.query(`DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2`, [orgId, doc.documentId]);
  await db.query(`INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)`, [
    orgId,
    doc.documentId,
    doc.title,
    doc.updatedBy,
  ]);
  for (const [i, p] of passages.entries()) {
    await db.query(`INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)`, [
      orgId,
      doc.documentId,
      p.line,
      p.content,
      toSqlVector(vectors[i]),
    ]);
  }
  return { replaced: (old.rowCount ?? 0) > 0 };
}

const round = (n: number) => Math.round(Number(n) * 1000) / 1000;
