import { env } from "cloudflare:workers";
import { assertVectors, MODEL, testEmbed, THRESHOLDS, type EmbedderName } from "./vectors";

// Embeddings Worker ke AI binding se (bge-m3, 1,024 numbers). Sawal aur passages HAMESHA isi ek model se:
// alag models ke vectors alag "naqshe" par hote hain, un ka faasla bematlab hota hai.
// EMBEDDER=test (tests aur CI) par deterministic test embedder, network ke baghair.

export function embedderName(): EmbedderName {
  return (env as unknown as { EMBEDDER?: string }).EMBEDDER === "test" ? "test" : "bge-m3";
}

export function matchThreshold(): number {
  return THRESHOLDS[embedderName()];
}

/** Workers AI ek call mein zyada se zyada itne texts leta hai; zyada hon to tukdon mein. */
const BATCH = 50;

export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (embedderName() === "test") return assertVectors(testEmbed(texts), texts.length);
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const chunk = texts.slice(i, i + BATCH);
    const res = (await env.AI.run(MODEL, { text: chunk })) as { data?: unknown };
    out.push(...assertVectors(res.data, chunk.length));
  }
  return out;
}
