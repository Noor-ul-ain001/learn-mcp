import { env } from "cloudflare:workers";
import { testEmbed } from "./test-embedder.ts";
import { checkVectors, EMBEDDING_MODEL, type EmbedderName } from "./vectors.ts";
import { inSpan } from "../observability/trace";

// Embedding inside the Worker, through the AI binding (wrangler.jsonc): no
// API token, the binding is the credential. The EMBEDDER variable picks the
// model; only the tests set it to "test" (vitest.config.ts), so they need no
// network.

// bge-m3 takes a batch of texts per call; 50 keeps each call small.
const BATCH = 50;

export function activeEmbedder(): EmbedderName {
  // wrangler types reads the literal "bge-m3" from wrangler.jsonc; the tests override it.
  return (env.EMBEDDER as string) === "test" ? "test" : "bge-m3";
}

/** One 1,024-number vector per text, in order. Throws EmbeddingError on anything else. */
export async function embed(texts: string[]): Promise<number[][]> {
  if (activeEmbedder() === "test") return checkVectors(texts.map(testEmbed), texts.length);
  const vectors: unknown[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const result = (await inSpan("workers-ai.embed", { "ai.model": EMBEDDING_MODEL, "ai.inputs": batch.length }, () => env.AI.run(EMBEDDING_MODEL, { text: batch }))) as { data?: unknown };
    if (!Array.isArray(result.data)) vectors.push(undefined);
    else vectors.push(...result.data);
  }
  return checkVectors(vectors, texts.length);
}
