// Search by meaning ke saade hisse: koi Cloudflare import nahi, is liye Worker, Node scripts (embed, eval)
// aur tests teeno ise use karte hain.

export const DIMENSIONS = 1024;
export const MODEL = "@cf/baai/bge-m3";

export type EmbedderName = "bge-m3" | "test";

/**
 * Kitna qareeb "kaafi qareeb" hai (cosine similarity, 1 = bilkul ek jaisa). Is se kam par tool abstain karta hai.
 * Har model ka apna paimana hota hai, is liye har embedder ka apna threshold. Yeh numbers
 * `npm run eval:retrieval` se chune gaye hain (NOTES.md).
 */
export const THRESHOLDS: Record<EmbedderName, number> = { "bge-m3": 0.55, test: 0.2 };

/** Model ka jawab sirf tab qubool jab har vector mein theek 1,024 finite numbers hon. Warna zor se fail. */
export function assertVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Embedding failed: expected ${expected} vectors, got ${Array.isArray(vectors) ? vectors.length : typeof vectors}`);
  }
  for (const [i, v] of vectors.entries()) {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding failed: vector ${i} does not have ${DIMENSIONS} finite numbers`);
    }
  }
  return vectors as number[][];
}

// ───────────── Test embedder ─────────────
// Deterministic aur offline: unit tests aur CI ko network ya model ki zaroorat nahi. Yeh "meaning" nahi
// samajhta, sirf alfaaz milata hai (bag of words, hashing se 1,024 khaanon mein), is liye asli model ka
// mukabla nahi karta; sirf plumbing (dims, RLS, threshold, cite/abstain) ko parakhne ke liye hai.

const STOP = new Set(
  "a an and are as at be by can do does for from how i if in is it its me my of on or our the their them this to was we what when which who will with you your".split(" "),
);
// Chand aam ham-maani alfaaz, taake test embedder simple paraphrase par bilkul andha na ho.
const SYNONYMS: Record<string, string> = {
  refund: "return", refunds: "return", returned: "return", returning: "return", back: "return",
  discount: "discount", discounts: "discount", off: "discount", reduction: "discount", percent: "discount",
  credit: "credit", pay: "payment", paid: "payment", paying: "payment", payment: "payment", invoice: "payment", invoices: "payment",
  days: "day", damaged: "damage", broken: "damage", expired: "expiry", expire: "expiry",
};

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9%\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t))
    .map((t) => SYNONYMS[t] ?? t.replace(/(ies)$/, "y").replace(/(es|s)$/, ""))
    .map((t) => SYNONYMS[t] ?? t);
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const v = new Array<number>(DIMENSIONS).fill(0);
    for (const t of tokens(text)) {
      const h = fnv1a(t);
      v[h % DIMENSIONS] += h & 0x80000000 ? -1 : 1;
    }
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  });
}

// ───────────── Helpers ─────────────

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** pgvector ka text roop: '[0.1,0.2,...]', parameter ke taur par bheja jata hai ($1::vector), SQL mein joda nahi. */
export function toSqlVector(v: number[]): string {
  return `[${v.join(",")}]`;
}

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 100;

export type Passage = { line: number; content: string };

/**
 * Document ko ek passage per rule mein todo. Numbered rules ("1. ...", "2) ...") ho to wahi, warna har
 * khali-line se alag paragraph. Line = rule ka number (ya paragraph ka number), cite karne ke liye.
 * "# Title" wali line title hai, passage nahi.
 */
export function splitRules(text: string): Passage[] {
  const lines = text.split(/\r?\n/);
  const numbered: Passage[] = [];
  for (const raw of lines) {
    const m = raw.match(/^\s*(\d{1,3})[.)]\s+(.+?)\s*$/);
    if (m) numbered.push({ line: Number(m[1]), content: m[2] });
    else if (numbered.length && raw.trim() && !raw.trim().startsWith("#")) {
      // Pichle rule ki agli line (lamba rule do lines mein).
      numbered[numbered.length - 1].content += ` ${raw.trim()}`;
    }
  }
  if (numbered.length) return numbered;
  return text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#.*$/m, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((content, i) => ({ line: i + 1, content }));
}

/**
 * Passage ka woh text jo embed hota hai: document ka title + rule. Title se rule ko context milta hai
 * ("Returns policy: ... within 14 days"). Tool, npm run embed aur eval teeno yahi use karte hain.
 */
export function passageText(title: string, content: string): string {
  return `${title}: ${content}`;
}
