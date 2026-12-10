import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool } from "../mcp-client";
import { asConnector, asSuperuser } from "../pg";
import { asUser, setUpCompanies, type Company } from "../tenancy/companies";
import { loadDocument, loadPolicies } from "./policies";

// Search by meaning, across the three companies of the cross-tenant suite:
//   Alice  shared tier     the "standard" policies (10 percent without asking)
//   Carol  shared tier     the "strict" policies (5 percent without asking)
//   Bob    dedicated tier  the "standard" policies, in the enterprise database
// Each also has one secret document only they have, so a leak shows up as
// that text in someone else's reply.

interface Passage {
  document_id: string;
  line: number;
  content: string;
  similarity: number;
}
interface Search {
  abstained: boolean;
  passages: Passage[];
  message: string;
}
interface Products {
  products: Array<{ name: string; sku: string | null; matched_by: string; similarity: number | null }>;
}

const secret = (name: string) => `# ${name} Secret\n\n1. The ${name} Secret pricing code word for wholesale pineapple orders is ${name.toLowerCase()}-zebra.`;
const SECRET_QUESTION = (name: string) => `What is the ${name} Secret pricing code word for wholesale pineapple orders?`;

let alice: Company;
let carol: Company;
let bob: Company;

beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
  await loadPolicies(alice.user.orgId, "standard");
  await loadPolicies(carol.user.orgId, "strict");
  await loadPolicies(bob.user.orgId, "standard", env.TEST_ENTERPRISE_OWNER_DATABASE_URL);
  await loadDocument(alice.user.orgId, "alice-secret", secret("Alice"));
  await loadDocument(carol.user.orgId, "carol-secret", secret("Carol"));
  await loadDocument(bob.user.orgId, "bob-secret", secret("Bob"), env.TEST_ENTERPRISE_OWNER_DATABASE_URL);
});

const search = (company: Company, question: string, extra: Record<string, unknown> = {}) =>
  callTool<Search>("search_sales_policy", { question, ...extra }, asUser(company.user));

describe("search_sales_policy cites or abstains", () => {
  it("returns the matching rule with its document, line and similarity, and tells the model to cite it", async () => {
    const result = await search(alice, "How much discount can I give without asking anyone?");
    expect(result.isError).toBeFalsy();
    const { abstained, passages } = result.structuredContent!;
    expect(abstained).toBe(false);
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages[0]).toMatchObject({ document_id: "discounts", line: 1 });
    expect(passages[0]!.content).toContain("10 percent");
    expect(passages[0]!.similarity).toBeGreaterThan(0);
    // Closest first.
    const sims = passages.map((p) => p.similarity);
    expect(sims).toEqual([...sims].sort((a, b) => b - a));
    expect(result.content[0]!.text).toContain("(discounts, rule 1)");
  });

  it("abstains below the threshold: no passages, and a message telling the model to say so", async () => {
    const result = await search(alice, "Who won the cricket match yesterday?");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent!.message).toContain("don't cover");
  });

  it("gives each company its own rule for the same question", async () => {
    const question = "How much discount can I give without asking anyone?";
    const mine = (await search(alice, question)).structuredContent!.passages[0]!;
    const carols = (await search(carol, question)).structuredContent!.passages[0]!;
    const bobs = (await search(bob, question)).structuredContent!.passages[0]!;
    expect(mine.content).toContain("10 percent");
    expect(carols.content).toContain("5 percent");
    expect(bobs.content).toContain("10 percent");
  });
});

describe("tenant isolation: one company's search never returns another company's passage", () => {
  it("each company finds its own secret rule, and nobody else's, even when asking for it word for word", async () => {
    const all = { Alice: alice, Carol: carol, Bob: bob };
    for (const [askerName, asker] of Object.entries(all)) {
      for (const ownerName of Object.keys(all)) {
        const result = await search(asker, SECRET_QUESTION(ownerName));
        expect(result.isError, `${askerName} asking for ${ownerName}'s`).toBeFalsy();
        const text = JSON.stringify(result);
        if (askerName === ownerName) {
          expect(result.structuredContent!.passages[0]?.content, askerName).toContain(`${ownerName} Secret`);
        } else {
          expect(text, `${askerName} saw ${ownerName}'s secret`).not.toContain(`${ownerName} Secret`);
          expect(text, `${askerName} saw ${ownerName}'s code word`).not.toContain(`${ownerName.toLowerCase()}-zebra`);
        }
      }
    }
  });

  it("ignores a company ID in the arguments: the company comes only from the token", async () => {
    const result = await search(carol, SECRET_QUESTION("Alice"), { org_id: alice.user.orgId, orgId: alice.user.orgId });
    expect(JSON.stringify(result)).not.toContain("Alice Secret");
  });

  it("row-level security hides another company's passages even from a query that forgets its filter", async () => {
    await asConnector(carol.user.orgId, async (client) => {
      const { rows } = await client.query<{ org_id: string }>("select distinct org_id from policy_passages");
      expect(rows.map((r) => r.org_id)).toEqual([carol.user.orgId]);
      const docs = await client.query("select * from policy_documents where org_id = $1", [alice.user.orgId]);
      expect(docs.rowCount).toBe(0);
    });
  });

  it("a dedicated company's passages are only in its own database", async () => {
    const inShared = await asSuperuser((c) => c.query("select count(*)::int as n from policy_passages where org_id = $1", [bob.user.orgId]));
    const inOwn = await asSuperuser(
      (c) => c.query("select count(*)::int as n from policy_passages where org_id = $1", [bob.user.orgId]),
      env.TEST_ENTERPRISE_OWNER_DATABASE_URL,
    );
    expect(inShared.rows[0].n).toBe(0);
    expect(inOwn.rows[0].n).toBeGreaterThan(0);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for, from its description", async () => {
    const result = await callTool<Products>("find_products", { description: "detergent for washing clothes" }, asUser(alice.user));
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent!.products[0]).toMatchObject({ name: "Washing Powder 1kg", matched_by: "meaning" });
  });

  it("finds a product by its code, which search by meaning alone can miss", async () => {
    const result = await callTool<Products>("find_products", { description: "Do we stock SAF-1G?" }, asUser(bob.user));
    expect(result.structuredContent!.products[0]).toMatchObject({ name: "Saffron 1g", sku: "SAF-1G", matched_by: "code or name", similarity: null });
  });

  it("returns nothing, not a guess, when no product is close", async () => {
    const result = await callTool<Products>("find_products", { description: "vaccines kept cold in a fridge" }, asUser(carol.user));
    expect(result.structuredContent!.products).toEqual([]);
    expect(result.content[0]!.text).toContain("doesn't sell");
  });
});
