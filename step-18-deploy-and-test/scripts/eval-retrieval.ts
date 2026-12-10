// Measures retrieval with the fixed question set in evals/retrieval.json
// (book lesson 19.16), on a throwaway local Postgres with pgvector (PGlite),
// so it never touches Neon and gives the same numbers on every machine.
//
//   npm run eval:retrieval                          test embedder (CI: no network)
//   npm run eval:retrieval -- --embedder=bge-m3     the real model, via Workers AI
//   add --sweep to see every threshold, --check to fail when a number drops
//   below evals/baseline.json (CI runs it with --check)
//
// It runs the server's own code: the same migrations, the same splitter, the
// same search SQL, as the connector role with the company set, under the
// same row-level security. Two numbers matter:
//   found in top three   the expected rule is among the three passages returned
//   abstained correctly  an off-topic question returned no passage at all

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { aboveThreshold, findProducts, nearestPassages, type FoundPassage } from "../src/retrieval/search.ts";
import { PRODUCT_THRESHOLD, SIMILARITY_THRESHOLD, toPgVector } from "../src/retrieval/vectors.ts";
import { createEmbedder, embedderFromArgs } from "./embedder.ts";
import { loadPolicySet, queryOn } from "./policies.ts";

interface Question {
  company: string;
  question: string;
  expect: string;
}
interface ProductQuestion {
  question: string;
  expect: string;
  kind: "meaning" | "code";
}
interface QuestionSet {
  companies: Record<string, string>;
  questions: Question[];
  productQuestions: ProductQuestion[];
}
interface Scores {
  found: number;
  abstained: number;
  products: number;
}

const set = JSON.parse(readFileSync(new URL("../evals/retrieval.json", import.meta.url), "utf8")) as QuestionSet;
const embedder = await createEmbedder(embedderFromArgs("test"));
const thresholdArg = process.argv.find((a) => a.startsWith("--threshold="));
const threshold = thresholdArg ? Number(thresholdArg.slice("--threshold=".length)) : SIMILARITY_THRESHOLD[embedder.name];
const PORT = 54339;
const URL_ = `postgres://postgres@127.0.0.1:${PORT}/postgres?sslmode=disable`;

// 1. A fresh local Postgres with pgvector, migrated by the real runner.
const db = await PGlite.create({ extensions: { vector } });
const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: PORT, maxConnections: 8 });
await server.start();
const client = new pg.Client({ connectionString: URL_ });
let failed = false;
try {
  await promisify(execFile)(process.execPath, ["scripts/migrate.ts"], { env: { ...process.env, DB_ENV_ONLY: "1", DATABASE_URL: URL_ } });
  await client.connect();
  const query = queryOn(client);

  // 2. Load the data with this embedder: the demo products, and each company's policies.
  await client.query("begin");
  await client.query("select set_config('app.tenant_id', 'org_demo', true)");
  const products = await query<{ product_id: number; description: string }>(
    "select product_id, description from products where org_id = 'org_demo' and description is not null order by product_id",
    [],
  );
  const productVectors = await embedder.embed(products.map((p) => p.description));
  for (const [i, p] of products.entries()) {
    await query("update products set description_embedding = $2::vector where org_id = 'org_demo' and product_id = $1", [p.product_id, toPgVector(productVectors[i]!)]);
  }
  await client.query("commit");
  for (const [orgId, policies] of Object.entries(set.companies)) {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    await loadPolicySet(client, orgId, policies, embedder);
    await client.query("commit");
  }

  /** Runs `work` as the Worker would: connector role, company set, read only. */
  async function asCompany<T>(orgId: string, work: () => Promise<T>): Promise<T> {
    await client.query("begin read only");
    try {
      await client.query("set local role stockroom_app");
      await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      return await work();
    } finally {
      await client.query("rollback");
    }
  }

  // 3. Ask every question once; the threshold is applied afterwards, so a sweep needs no re-embedding.
  const questionVectors = await embedder.embed(set.questions.map((q) => q.question));
  const results: Array<{ q: Question; top: FoundPassage[] }> = [];
  for (const [i, q] of set.questions.entries()) {
    results.push({ q, top: await asCompany(q.company, () => nearestPassages(query, q.company, questionVectors[i]!, 3)) });
  }
  const score = (t: number) => {
    let found = 0;
    let abstained = 0;
    for (const { q, top } of results) {
      const kept = aboveThreshold(top, t).map((p) => `${p.document_id}:${p.line}`);
      if (q.expect === "abstain") abstained += kept.length === 0 ? 1 : 0;
      else found += kept.includes(q.expect) ? 1 : 0;
    }
    return { found, abstained };
  };
  const answerable = set.questions.filter((q) => q.expect !== "abstain").length;
  const offTopic = set.questions.length - answerable;

  console.log(`Embedder: ${embedder.name}   threshold: ${threshold}\n`);
  for (const { q, top } of results) {
    const kept = aboveThreshold(top, threshold).map((p) => `${p.document_id}:${p.line}`);
    const ok = q.expect === "abstain" ? kept.length === 0 : kept.includes(q.expect);
    const tops = top.map((p) => `${p.document_id}:${p.line} ${p.similarity.toFixed(3)}`).join(", ");
    console.log(`${ok ? "PASS" : "FAIL"}  [${q.company}] ${q.question}\n      expect ${q.expect}; nearest: ${tops}`);
  }

  // 4. Products: by meaning only, and hybrid (by code or name, then meaning).
  const productQVectors = await embedder.embed(set.productQuestions.map((q) => q.question));
  const productThreshold = PRODUCT_THRESHOLD[embedder.name];
  let meaningOnly = 0;
  let hybrid = 0;
  console.log("");
  for (const [i, q] of set.productQuestions.entries()) {
    const m = await asCompany("org_demo", () => findProducts(query, "org_demo", q.question, productQVectors[i]!, productThreshold, { byWords: false, limit: 3 }));
    const h = await asCompany("org_demo", () => findProducts(query, "org_demo", q.question, productQVectors[i]!, productThreshold, { limit: 3 }));
    const nearest = await asCompany("org_demo", () => findProducts(query, "org_demo", q.question, productQVectors[i]!, -1, { byWords: false, limit: 3 }));
    const inM = m.some((p) => p.name === q.expect);
    const inH = h.some((p) => p.name === q.expect);
    meaningOnly += inM ? 1 : 0;
    hybrid += inH ? 1 : 0;
    console.log(`${inH ? "PASS" : "FAIL"}  [${q.kind}] ${q.question} -> expect ${q.expect}; meaning only: ${inM ? "found" : "missed"}; hybrid: ${inH ? "found" : "missed"}`);
    console.log(`      nearest by meaning: ${nearest.map((p) => `${p.name} ${p.similarity?.toFixed(3)}`).join(", ")}`);
  }

  const now = score(threshold);
  const scores: Scores = { found: now.found, abstained: now.abstained, products: hybrid };
  console.log(`\nFound in top three:   ${now.found}/${answerable}`);
  console.log(`Abstained correctly:  ${now.abstained}/${offTopic}`);
  console.log(`Products found:       ${hybrid}/${set.productQuestions.length} hybrid, ${meaningOnly}/${set.productQuestions.length} by meaning only`);

  if (process.argv.includes("--sweep")) {
    console.log("\nthreshold  found  abstained");
    for (let t = 0.2; t <= 0.8001; t += 0.025) {
      const s = score(t);
      console.log(`${t.toFixed(3).padStart(9)}  ${String(s.found).padStart(2)}/${answerable}  ${String(s.abstained).padStart(4)}/${offTopic}`);
    }
  }

  if (process.argv.includes("--check")) {
    const baseline = (JSON.parse(readFileSync(new URL("../evals/baseline.json", import.meta.url), "utf8")) as Record<string, Scores>)[embedder.name];
    if (!baseline) throw new Error(`evals/baseline.json has no numbers for ${embedder.name}.`);
    for (const key of ["found", "abstained", "products"] as const) {
      if (scores[key] < baseline[key]) {
        console.error(`DROPPED: ${key} is ${scores[key]}, the baseline is ${baseline[key]}.`);
        failed = true;
      }
    }
    console.log(failed ? "\nRetrieval got worse than the baseline." : "\nNo number is below the baseline.");
  }
} catch (err) {
  console.error(`Eval failed: ${(err as Error).message}`);
  failed = true;
} finally {
  await client.end().catch(() => {});
  await embedder.close();
  await server.stop();
  await db.close();
}
if (failed) process.exitCode = 1;
