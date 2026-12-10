import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { activeEmbedder, embed } from "../retrieval/embed";
import { findProducts } from "../retrieval/search";
import { PRODUCT_THRESHOLD } from "../retrieval/vectors";
import { tableText } from "../sales/table-result";
import { logToolFailure, toolError } from "../tool-errors";

// Products by meaning ("something to fry pakoras in") from their one-line
// descriptions, plus by code or name ("OIL-1L"), which embeddings handle
// poorly: hybrid search, kept because the question set showed it helps
// (NOTES.md). Only the signed-in company's products, inside forTenant().

const inputSchema = z.object({
  description: z
    .string()
    .trim()
    .min(2)
    .max(200)
    .describe("What the user is looking for, in their words (\"something for washing clothes\"), or a product code such as OIL-1L."),
});

const productSchema = z.object({
  name: z.string(),
  sku: z.string().nullable(),
  description: z.string(),
  list_price: z.number().describe("Today's list price, in the company's currency."),
  similarity: z.number().nullable().describe("Null when found by code or name."),
  matched_by: z.enum(["code or name", "meaning"]),
});
const outputSchema = z.object({ products: z.array(productSchema) });

export function registerFindProducts(server: McpServer): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Find the user's company's products by what they are for, in plain words (\"something sweet to drink\"), or by product code (\"OIL-1L\") or name. " +
        "Returns up to five products with code, description and list price, best match first. Name the products you use in your answer; if none come back, say the company doesn't sell a match.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ description }, ctx) => {
      try {
        const [vector] = await embed([description]);
        const products = (
          await forTenant(ctx, (query, caller) => findProducts(query, caller.orgId, description, vector!, PRODUCT_THRESHOLD[activeEmbedder()]))
        ).map((p) => ({ ...p, similarity: p.similarity === null ? null : Math.round(p.similarity * 1000) / 1000 }));
        if (products.length === 0) {
          return {
            content: [{ type: "text", text: "No product matches. Tell the user the company doesn't sell anything that fits, and don't suggest products that weren't returned." }],
            structuredContent: { products },
          };
        }
        return {
          content: [{ type: "text", text: tableText(`${products.length} product(s), best match first.`, ["name", "sku", "list_price", "matched_by", "description"], products) }],
          structuredContent: { products },
        };
      } catch (error) {
        logToolFailure("find_products", error, ctx);
        return toolError("Product search is unavailable just now. Try find_products again in a moment.");
      }
    },
  );
}
