import { env } from "cloudflare:workers";
import { Client } from "pg";
import { documentTitle, splitRules } from "../../src/retrieval/passages";
import { replaceDocument, type Query } from "../../src/retrieval/search";
import { testEmbed } from "../../src/retrieval/test-embedder";
import standardCredit from "../../policies/standard/credit-terms.md?raw";
import standardDiscounts from "../../policies/standard/discounts.md?raw";
import standardReturns from "../../policies/standard/returns.md?raw";
import strictCredit from "../../policies/strict/credit-terms.md?raw";
import strictDiscounts from "../../policies/strict/discounts.md?raw";
import strictReturns from "../../policies/strict/returns.md?raw";

// Loads the sample policies (policies/) into a test company, the way
// `npm run embed` does for a real one: the same splitter, the same SQL, with
// the test embedder, as the owner with the company set.

const SETS = {
  standard: { discounts: standardDiscounts, returns: standardReturns, "credit-terms": standardCredit },
  strict: { discounts: strictDiscounts, returns: strictReturns, "credit-terms": strictCredit },
} as const;

/** Loads one policy document from text into orgId. */
export async function loadDocument(orgId: string, documentId: string, text: string, database = env.TEST_OWNER_DATABASE_URL): Promise<void> {
  const client = new Client({ connectionString: database });
  client.on("error", () => {});
  await client.connect();
  try {
    const query: Query = async (sql, params) => (await client.query(sql, params)).rows;
    await client.query("BEGIN");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const passages = splitRules(text);
    await replaceDocument(query, orgId, { documentId, title: documentTitle(text) ?? documentId, passages, embeddings: passages.map((p) => testEmbed(p.content)) }, "test");
    await client.query("COMMIT");
  } finally {
    await client.end().catch(() => {});
  }
}

/** Loads a whole sample set (standard or strict) into orgId. */
export async function loadPolicies(orgId: string, set: keyof typeof SETS, database?: string): Promise<void> {
  for (const [documentId, text] of Object.entries(SETS[set])) await loadDocument(orgId, documentId, text, database);
}
