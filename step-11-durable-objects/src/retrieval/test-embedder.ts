import { EMBEDDING_DIMENSIONS } from "./vectors.ts";

// A deterministic stand-in for bge-m3, for unit tests and CI: no network, no
// Cloudflare login, and the same text always gives the same vector.
//
// It is a "bag of words": each meaningful word (lower-cased, crudely stemmed,
// with a few synonyms folded together) adds 1 to one of the 1,024 slots,
// picked by a hash of the word, and the vector is scaled to length 1. Two
// texts are similar when they share words, so it understands far less than
// the real model ("fry" and "cooking" share nothing here). That is fine: it
// tests the plumbing (dimensions, row-level security, citations, the
// threshold), while the measured run with the real model tests the meaning.

const STOP_WORDS = new Set(
  ("a an and are as at be by can could do does for from get give has have how i if in is it its may me might my no not of on or our " +
    "should so than that the their them then there they this to us was we what when where which who will with would you your any can't don't")
    .split(" "),
);

// Words the policies use, and what people say instead. Deliberately small:
// it only has to make the test questions behave like real ones.
const SYNONYMS: Record<string, string> = {
  off: "discount",
  percent: "percent",
  "%": "percent",
  money: "refund",
  back: "return",
  send: "return",
  owe: "balance",
  pay: "payment",
  paid: "payment",
  late: "overdue",
  boss: "manager",
  approve: "approval",
  ok: "allow",
  allowed: "allow",
  days: "day",
};

function stem(word: string): string {
  const w = SYNONYMS[word] ?? word;
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s")) return w.slice(0, -1);
  return w;
}

/** The words the test embedder counts, in order. Exported for the tests. */
export function testTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/%/g, " % ")
    .split(/[^a-z0-9%]+/)
    .filter((w) => w.length > 0 && !STOP_WORDS.has(w))
    .map(stem);
}

// FNV-1a: a tiny, stable string hash. Any stable hash would do.
function hash(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** One 1,024-number unit vector for `text`. Empty text gives a vector of zeros. */
export function testEmbed(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of testTokens(text)) v[hash(word) % EMBEDDING_DIMENSIONS]! += 1;
  const length = Math.hypot(...v);
  return length === 0 ? v : v.map((x) => x / length);
}
