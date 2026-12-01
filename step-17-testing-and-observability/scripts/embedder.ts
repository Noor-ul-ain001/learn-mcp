// Node scripts (embed, eval) ke liye embedder. "bge-m3" = asli model, Worker wale AI binding se, wrangler ke
// getPlatformProxy ke zariye (AI binding hamesha Cloudflare par chalta hai; `wrangler login` chahiye).
// "test" = deterministic offline embedder (CI). Dono src/vectors.ts ke assertVectors se guzarte hain.
import { assertVectors, MODEL, testEmbed, type EmbedderName } from "../src/vectors.ts";

export type Embedder = { name: EmbedderName; embed(texts: string[]): Promise<number[][]>; dispose(): Promise<void> };

export function embedderFromArgs(argv = process.argv): EmbedderName {
  const arg = argv.find((a) => a.startsWith("--embedder="))?.split("=")[1];
  if (arg && arg !== "test" && arg !== "bge-m3") throw new Error(`Unknown --embedder=${arg} (use test or bge-m3)`);
  return (arg as EmbedderName | undefined) ?? "bge-m3";
}

export async function makeEmbedder(name: EmbedderName): Promise<Embedder> {
  if (name === "test") {
    return { name, embed: async (texts) => assertVectors(testEmbed(texts), texts.length), dispose: async () => {} };
  }
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy<{ AI: Ai }>({ configPath: "wrangler.jsonc" });
  return {
    name,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 50) {
        const chunk = texts.slice(i, i + 50);
        const res = (await proxy.env.AI.run(MODEL, { text: chunk })) as { data?: unknown };
        out.push(...assertVectors(res.data, chunk.length));
      }
      return out;
    },
    dispose: () => proxy.dispose(),
  };
}
