// What every embedding in this server must look like, and the similarity a
// search must reach before it is used. Shared by the Worker (src/retrieval/
// embed.ts) and the Node scripts (npm run embed, npm run eval:retrieval), so
// this file imports nothing from the Worker.

/** The Workers AI embeddings model. Passages and questions MUST use the same one. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";

/** bge-m3 gives 1,024 numbers per text; the column is vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

/** Which embedder made a vector: the real model, or the deterministic test one. */
export type EmbedderName = "bge-m3" | "test";

/**
 * The lowest cosine similarity a passage needs to be returned. Below it the
 * search abstains instead of offering the closest wrong rule.
 *
 * Each embedder needs its own: similarities from two models aren't on the
 * same scale. The bge-m3 value was tuned with `npm run eval:retrieval --
 * --embedder=bge-m3 --sweep` (NOTES.md records the run); the test value with
 * the same command and the test embedder.
 */
export const SIMILARITY_THRESHOLD: Record<EmbedderName, number> = {
  "bge-m3": 0.58,
  test: 0.25,
};

/**
 * Products have their own: a description is one short sentence, so scores
 * run lower. At 0.45 "something to fry pakoras in" returned Saffron (0.515);
 * at 0.55 it returns nothing, which is the honest answer (NOTES.md).
 */
export const PRODUCT_THRESHOLD: Record<EmbedderName, number> = {
  "bge-m3": 0.55,
  test: 0.2,
};

/** Thrown when an embedder returns the wrong number of vectors or numbers. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/**
 * Fails loudly unless there is one vector per text and every vector has
 * exactly 1,024 finite numbers. A wrong-sized vector stored once makes every
 * later search wrong in a way nobody notices, so it must never get that far.
 */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new EmbeddingError(`Expected ${expected} embeddings, got ${Array.isArray(vectors) ? vectors.length : "none"}.`);
  }
  for (const [i, v] of vectors.entries()) {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(`Embedding ${i} has ${Array.isArray(v) ? v.length : 0} numbers; ${EMBEDDING_DIMENSIONS} expected.`);
    }
    if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError(`Embedding ${i} contains a value that isn't a finite number.`);
    }
  }
  return vectors as number[][];
}

/** pgvector's text form, sent as a query parameter and cast with ::vector. */
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
