import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { signUpAndConnect } from "../auth-flow";
import { callConfirmedTool, callTool, currentUser } from "../mcp-client";
import { asSuperuser } from "../pg";
import { asUser } from "../tenancy/companies";

interface Added {
  document_id: string;
  title: string;
  version: number;
  rules: number;
}
interface Search {
  abstained: boolean;
  passages: Array<{ document_id: string; line: number; content: string }>;
}

const DELIVERY_V1 = "# Delivery charges\n\n1. Orders under 5,000 rupees pay a delivery charge of 300 rupees.\n2. Delivery to Gilgit and Skardu takes up to ten working days.";
const DELIVERY_V2 = "# Delivery charges\n\n1. Orders under 8,000 rupees pay a delivery charge of 450 rupees.";

const add = (args: Record<string, unknown>, as = asUser(currentUser())) => callConfirmedTool<Added>("add_policy_document", args, as);
const search = (question: string, as = asUser(currentUser())) => callTool<Search>("search_sales_policy", { question }, as);

describe("add_policy_document", () => {
  it("splits a document into one passage per rule, embeds it and makes it searchable", async () => {
    const result = await add({ document_id: "delivery-charges", text: DELIVERY_V1 });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toEqual({ document_id: "delivery-charges", title: "Delivery charges", version: 1, rules: 2 });

    const found = await search("What delivery charge do orders under 5,000 rupees pay?");
    expect(found.structuredContent!.passages[0]).toMatchObject({ document_id: "delivery-charges", line: 1 });
  });

  it("replaces the previous version in one go: the old rules are gone", async () => {
    const result = await add({ document_id: "delivery-charges", text: DELIVERY_V2 });
    expect(result.structuredContent).toMatchObject({ version: 2, rules: 1 });

    const found = await search("How long does delivery to Gilgit and Skardu take?");
    expect(JSON.stringify(found)).not.toContain("Skardu takes");
    const charge = await search("What delivery charge do small orders pay?");
    expect(charge.structuredContent!.passages[0]!.content).toContain("450 rupees");
  });

  it("refuses a document that is too large, or has no numbered rules, and saves nothing", async () => {
    const tooLarge = await add({ document_id: "too-big", text: `1. ${"Every rule. ".repeat(1000)}` });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.content[0]!.text).toMatch(/Nothing was saved\. The document is too large/);

    const noRules = await add({ document_id: "no-rules", text: "We are friendly to customers." });
    expect(noRules.isError).toBe(true);
    expect(noRules.content[0]!.text).toContain("No numbered rules");

    await asSuperuser(async (c) => {
      const { rows } = await c.query("select document_id from policy_documents where org_id = $1 and document_id in ('too-big', 'no-rules')", [currentUser().orgId]);
      expect(rows).toEqual([]);
    });
  });

  it("is refused to a member with a 403-style error, and saves nothing", async () => {
    const grace = await signUpAndConnect("Grace");
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", grace.userId).run();
    const result = await add({ document_id: "member-doc", text: "1. A member wrote this." }, asUser(grace));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Forbidden (403)");
    await asSuperuser(async (c) => {
      const { rows } = await c.query("select 1 from policy_documents where org_id = $1", [grace.orgId]);
      expect(rows).toEqual([]);
    });
  });

  it("adds the document to the caller's company only", async () => {
    const other = await signUpAndConnect("Other Company Admin");
    const found = await search("What delivery charge do small orders pay?", asUser(other));
    expect(found.structuredContent!.abstained).toBe(true);
    expect(JSON.stringify(found)).not.toContain("450 rupees");
  });

  it("refuses a malformed document id", async () => {
    const result = await add({ document_id: "Not A Slug!", text: "1. x" });
    expect(result.isError).toBe(true);
  });
});
