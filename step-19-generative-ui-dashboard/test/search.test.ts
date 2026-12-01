// Step 8: search by meaning. Runs with EMBEDDER=test (vitest.config.ts): deterministic, no network.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POLICIES } from "../policies/policies";
import { runEval, type Question } from "../scripts/eval-core";
import { assertVectors, DIMENSIONS, splitRules, testEmbed, THRESHOLDS, toSqlVector } from "../src/vectors";
import retrieval from "../evals/retrieval.json";
import baseline from "../evals/baseline.json";
import { asOwner, deleteCompanyData, makeEnterprise, orgOf, seedOneSale, signUpAndConnect, tool, confirmedTool, type Which } from "./helpers";

const doc = (set: "north" | "south", id: string) => POLICIES[set].find((d) => d.documentId === id)!;
const add = (token: string, set: "north" | "south", id: string) => {
  const d = doc(set, id);
  return confirmedTool(token, "add_policy_document", { document_id: d.documentId, title: d.title, text: d.text });
};

describe("step 08: vectors", () => {
  it("splits a document into one passage per numbered rule, keeping the rule number as the line", () => {
    expect(splitRules("# Title\n1. First rule\n2) Second rule\n   continues here\n3. Third")).toEqual([
      { line: 1, content: "First rule" },
      { line: 2, content: "Second rule continues here" },
      { line: 3, content: "Third" },
    ]);
    expect(splitRules("# T\nOne paragraph.\n\nAnother one.")).toEqual([
      { line: 1, content: "One paragraph." },
      { line: 2, content: "Another one." },
    ]);
  });

  it("the test embedder gives deterministic 1,024-number unit vectors", () => {
    const [a, b] = testEmbed(["returns within 14 days", "returns within 14 days"]);
    expect(a).toHaveLength(DIMENSIONS);
    expect(a).toEqual(b);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
  });

  it("assertVectors fails loudly on a wrong count or size", () => {
    expect(() => assertVectors([[1, 2, 3]], 1)).toThrow(/1024|1,024/);
    expect(() => assertVectors([], 1)).toThrow(/expected 1/);
    expect(() => assertVectors([new Array(DIMENSIONS).fill(Number.NaN)], 1)).toThrow();
  });

  it("the retrieval question set stays at or above its baseline (test embedder, as in CI)", async () => {
    const report = await runEval(retrieval.questions as Question[], async (t) => testEmbed(t), THRESHOLDS.test);
    expect(report.foundInTop3).toBeGreaterThanOrEqual(baseline.test.foundInTop3);
    expect(report.abstainCorrect).toBeGreaterThanOrEqual(baseline.test.abstainCorrect);
  });
});

// Two companies: North on the shared tier, South on the enterprise tier (its own database).
let north: { token: string; org: string };
let south: { token: string; org: string };

beforeAll(async () => {
  const n = await signUpAndConnect("North");
  const s = await signUpAndConnect("South");
  north = { token: n.token, org: await orgOf(n.userId) };
  south = { token: s.token, org: await orgOf(s.userId) };
  await makeEnterprise(south.org);
  for (const id of ["discounts", "returns", "credit-terms"]) {
    expect((await add(north.token, "north", id)).isError).toBeFalsy();
    expect((await add(south.token, "south", id)).isError).toBeFalsy();
  }
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(north.org, "shared");
  await deleteCompanyData(south.org, "enterprise");
}, 60_000);

describe("step 08: search_sales_policy", () => {
  it("cites the rule by document and line", async () => {
    const res = await tool(north.token, "search_sales_policy", { question: "How much discount can a sales rep give without asking anyone?" });
    expect(res.structuredContent.abstained).toBe(false);
    expect(res.structuredContent.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(res.structuredContent.passages[0].text).toContain("10%");
    expect(res.content[0].text).toContain("(discounts, 1)");
  });

  it("abstains when the policies don't cover the question", async () => {
    const res = await tool(north.token, "search_sales_policy", { question: "What is the office wifi password?" });
    expect(res.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(res.content[0].text).toMatch(/don't cover/);
  });

  it("the same question gets each company's own rule (10% vs 5%), never the other company's", async () => {
    const q = { question: "What discount can reps give without approval?" };
    const n = await tool(north.token, "search_sales_policy", q);
    const s = await tool(south.token, "search_sales_policy", q);
    expect(n.structuredContent.passages[0].text).toContain("10%");
    expect(s.structuredContent.passages[0].text).toContain("5%");
    // No passage of the other company appears anywhere in either answer.
    const northRules = POLICIES.north.flatMap((d) => splitRules(d.text).map((p) => p.content));
    const southRules = POLICIES.south.flatMap((d) => splitRules(d.text).map((p) => p.content));
    for (const p of n.structuredContent.passages) expect(southRules).not.toContain(p.text);
    for (const p of s.structuredContent.passages) expect(northRules).not.toContain(p.text);
  });

  it("a company with no documents abstains instead of borrowing another company's", async () => {
    const empty = await signUpAndConnect("Empty");
    const res = await tool(empty.token, "search_sales_policy", { question: "How much discount can a sales rep give without asking anyone?" });
    expect(res.structuredContent).toMatchObject({ abstained: true, passages: [] });
  });
});

describe("step 08: add_policy_document", () => {
  it("replaces the previous version of a document for that company only", async () => {
    const v2 = "# Delivery\n1. We deliver within 2 days in Lahore.\n2. Delivery is free above PKR 20,000.";
    expect((await confirmedTool(north.token, "add_policy_document", { document_id: "delivery", title: "Delivery policy", text: v2 })).structuredContent).toMatchObject({ passages: 2, replaced: false });
    const v3 = "# Delivery\n1. We deliver within 3 days anywhere in Punjab.";
    expect((await confirmedTool(north.token, "add_policy_document", { document_id: "delivery", title: "Delivery policy", text: v3 })).structuredContent).toMatchObject({ passages: 1, replaced: true });
    const lines = await asOwner(async (db) => (await db.query(`SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery'`, [north.org])).rows);
    expect(lines).toEqual([{ line: 1, content: "We deliver within 3 days anywhere in Punjab." }]);
  });

  it("refuses members, oversized documents, duplicate rule numbers and bad ids", async () => {
    const member = await signUpAndConnect("Member");
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(member.userId).run();
    expect((await confirmedTool(member.token, "add_policy_document", { document_id: "x", title: "X", text: "1. Rule" })).content[0].text).toContain("403");
    const big = await confirmedTool(north.token, "add_policy_document", { document_id: "big", title: "Big", text: "1. " + "x".repeat(20_001) });
    expect(big.isError).toBe(true);
    // Step 16: schema ab khud 20000 par rokta hai (tool ke andar ki check se pehle), is liye dono me se koi message.
    expect(big.content[0].text).toMatch(/limit is 20000|Input validation error.*20000/s);
    const dup = await confirmedTool(north.token, "add_policy_document", { document_id: "dup", title: "Dup", text: "1. A\n1. B" });
    expect(dup.content[0].text).toMatch(/same number/);
    const bad = await confirmedTool(north.token, "add_policy_document", { document_id: "Bad Id!", title: "X", text: "1. A" });
    expect(bad.isError).toBe(true);
  });
});

describe("step 08: find_products", () => {
  it("finds the company's own products by what they are for, and nothing from the other company", async () => {
    await seedOneSale(north.org, "shared"); // gives North a category to hang products on
    await asOwner(async (db) => {
      const cat = (await db.query(`SELECT category_id FROM categories WHERE org_id = $1 LIMIT 1`, [north.org])).rows[0].category_id;
      const rows: [string, string][] = [
        ["Cooking Oil 1L", "Vegetable cooking oil for frying and deep frying."],
        ["Wheat Flour 10kg", "Whole wheat atta for making roti and chapati dough."],
      ];
      for (const [name, description] of rows) {
        const [v] = testEmbed([`${name}: ${description}`]);
        await db.query(`INSERT INTO products (org_id, category_id, name, list_price, description, description_embedding) VALUES ($1, $2, $3, 100, $4, $5::vector)`, [
          north.org, cat, name, description, toSqlVector(v),
        ]);
      }
    }, "shared");
    const res = await tool(north.token, "find_products", { query: "something for frying" });
    expect(res.structuredContent.products[0].product).toBe("Cooking Oil 1L");
    const other = await tool(south.token, "find_products", { query: "something for frying" });
    expect(other.structuredContent.products).toEqual([]);
  });
});

// ───── RLS on the new tables, as the connector role, with no WHERE clause ─────
async function asConnector<T>(which: Which, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: which === "enterprise" ? env.TENANT_DB_ENTERPRISE.connectionString : env.HYPERDRIVE.connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}
const bypassesRls = await asConnector("shared", async (db) => (await db.query(`SELECT rolbypassrls AS b FROM pg_roles WHERE rolname = current_user`)).rows[0].b as boolean);

describe.skipIf(bypassesRls)("step 08: passages are under forced row-level security", () => {
  for (const which of ["shared", "enterprise"] as const) {
    it(`in the ${which} database, a query with no WHERE sees only the company set for the transaction`, async () => {
      const own = which === "shared" ? north : south;
      await asConnector(which, async (db) => {
        await db.query("BEGIN");
        try {
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [own.org]);
          for (const t of ["policy_documents", "policy_passages"]) {
            const { rows } = await db.query(`SELECT DISTINCT org_id FROM ${t}`);
            expect(rows.map((r) => r.org_id), t).toEqual([own.org]);
          }
          await db.query("SELECT set_config('app.tenant_id', '', true)");
          expect((await db.query(`SELECT count(*)::int AS n FROM policy_passages`)).rows[0].n).toBe(0);
          // Writing a passage for another company is refused (WITH CHECK).
          await expect(db.query(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ('someone-else', 'x', 'X')`)).rejects.toThrow(/row-level security/);
        } finally {
          await db.query("ROLLBACK");
        }
      });
    });
  }
});
