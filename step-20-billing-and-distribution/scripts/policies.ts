// Reads a set of sample policies from policies/<set>/*.md and loads them into
// one company, through the same splitter and the same SQL as the
// add_policy_document tool (src/retrieval/), so the script and the tool can't
// disagree about what a passage is.

import { readdirSync, readFileSync } from "node:fs";
import type pg from "pg";
import { documentTitle, splitRules, type Passage } from "../src/retrieval/passages.ts";
import { replaceDocument, type Query } from "../src/retrieval/search.ts";
import type { Embedder } from "./embedder.ts";

export interface PolicyDocument {
  documentId: string;
  title: string;
  passages: Passage[];
}

export const POLICY_SETS = ["standard", "strict"] as const;

export function readPolicySet(set: string): PolicyDocument[] {
  if (!(POLICY_SETS as readonly string[]).includes(set)) throw new Error(`--policies must be one of ${POLICY_SETS.join(", ")}, not ${set}`);
  const dir = new URL(`../policies/${set}/`, import.meta.url);
  return readdirSync(dir)
    .filter((f) => /^[a-z0-9-]+\.md$/.test(f))
    .sort()
    .map((file) => {
      const text = readFileSync(new URL(file, dir), "utf8");
      const documentId = file.replace(/\.md$/, "");
      return { documentId, title: documentTitle(text) ?? documentId, passages: splitRules(text) };
    });
}

/** A Query function on a pg client. */
export function queryOn(client: pg.Client): Query {
  return async (sql, params) => (await client.query(sql, params)).rows;
}

/**
 * Embeds and loads one policy set into orgId, inside the caller's open
 * transaction with the company already set. Returns the passage count.
 */
export async function loadPolicySet(client: pg.Client, orgId: string, set: string, embedder: Embedder): Promise<number> {
  let count = 0;
  for (const doc of readPolicySet(set)) {
    const embeddings = await embedder.embed(doc.passages.map((p) => p.content));
    await replaceDocument(queryOn(client), orgId, { ...doc, embeddings }, "embed-script");
    count += doc.passages.length;
  }
  return count;
}
