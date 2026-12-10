// The embedder for the Node scripts (npm run embed, npm run eval:retrieval).
//
//   --embedder=bge-m3  the real model on Workers AI (the default for `embed`)
//   --embedder=test    the deterministic test embedder: no network (CI)
//
// bge-m3 is reached one of two ways:
//   1. WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .env.owner (git-
//      ignored): a token with only the "Workers AI Read" permission. It is
//      deliberately NOT called CLOUDFLARE_API_TOKEN: wrangler would pick that
//      name up for deploys too.
//   2. Otherwise your `wrangler login`, through a local proxy to the AI
//      binding in scripts/workers-ai.jsonc. Nothing to create or store.
//
// Either way it is the same model the Worker uses, so passages embedded here
// and questions embedded by the Worker are comparable. Passages from one
// model and questions from another would be numbers on different scales:
// the "nearest" passage would be meaningless.

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { testEmbed } from "../src/retrieval/test-embedder.ts";
import { checkVectors, EMBEDDING_MODEL, type EmbedderName } from "../src/retrieval/vectors.ts";
import { ownerVar } from "./db.ts";

export interface Embedder {
  name: EmbedderName;
  embed(texts: string[]): Promise<number[][]>;
  close(): Promise<void>;
}

const BATCH = 50;

export function embedderFromArgs(fallback: EmbedderName): EmbedderName {
  const value = process.argv.find((a) => a.startsWith("--embedder="))?.slice("--embedder=".length) ?? fallback;
  if (value !== "bge-m3" && value !== "test") throw new Error(`--embedder must be bge-m3 or test, not ${value}`);
  return value;
}

type RunAi = (model: string, input: { text: string[] }) => Promise<{ data?: unknown }>;

async function batched(run: RunAi, texts: string[]): Promise<number[][]> {
  const vectors: unknown[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const result = await run(EMBEDDING_MODEL, { text: texts.slice(i, i + BATCH) });
    if (Array.isArray(result.data)) vectors.push(...result.data);
  }
  return checkVectors(vectors, texts.length);
}

export async function createEmbedder(name: EmbedderName): Promise<Embedder> {
  if (name === "test") {
    return { name, embed: async (texts) => checkVectors(texts.map(testEmbed), texts.length), close: async () => {} };
  }

  const token = ownerVar("WORKERS_AI_API_TOKEN");
  const account = ownerVar("CLOUDFLARE_ACCOUNT_ID");
  if (token && account) {
    const run: RunAi = async (model, input) => {
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!response.ok) throw new Error(`Workers AI answered ${response.status}. Check WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.`);
      return ((await response.json()) as { result?: { data?: unknown } }).result ?? {};
    };
    return { name, embed: (texts) => batched(run, texts), close: async () => {} };
  }

  // wrangler is CommonJS inside; createRequire loads it from this ES module.
  const require = createRequire(import.meta.url);
  const { getPlatformProxy } = require("wrangler") as {
    getPlatformProxy: (options: { configPath: string; persist: boolean }) => Promise<{ env: { AI: { run: RunAi } }; dispose: () => Promise<void> }>;
  };
  const proxy = await getPlatformProxy({ configPath: fileURLToPath(new URL("workers-ai.jsonc", import.meta.url)), persist: false });
  return { name, embed: (texts) => batched((m, i) => proxy.env.AI.run(m, i), texts), close: () => proxy.dispose() };
}
