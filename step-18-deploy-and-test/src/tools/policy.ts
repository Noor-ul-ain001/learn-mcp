import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { activeEmbedder, embed } from "../retrieval/embed";
import { DocumentFormatError, documentTitle, MAX_DOCUMENT_CHARS, splitRules } from "../retrieval/passages";
import { aboveThreshold, nearestPassages, replaceDocument } from "../retrieval/search";
import { SIMILARITY_THRESHOLD } from "../retrieval/vectors";
import { tenantFrom } from "../tenant";
import { adminOnly, logToolFailure, toolError } from "../tool-errors";
import { confirmationTokenSchema, requireConfirmation } from "../security/confirm";

// Search by meaning over the company's own sales policies (book lessons 19.13
// to 19.15): the question is embedded with the same model as the passages,
// the three nearest passages OF THIS COMPANY come back with their document
// and line, and below the threshold the tool abstains rather than offering
// the closest wrong rule. The company comes from the verified token and the
// search runs inside forTenant(), so row-level security filters it as well.

const ABSTAIN_MESSAGE =
  "The company's sales policies don't cover this question. Tell the user plainly that the policies don't answer it and that they should ask their manager. " +
  "Don't answer it from general knowledge as if it were company policy.";

const searchInput = z.object({
  question: z
    .string()
    .trim()
    .min(3, "Ask a question of at least 3 characters.")
    .max(500, "Keep the question under 500 characters.")
    .describe("The user's question in their own words, for example \"how much discount can I give without asking?\""),
});

const passageSchema = z.object({
  document_id: z.string().describe("The policy document, for the citation."),
  title: z.string(),
  line: z.number().int().describe("The rule's number in that document, for the citation."),
  content: z.string().describe("The rule's exact text."),
  similarity: z.number().describe("1 is the same meaning, 0 is unrelated."),
});
const searchOutput = z.object({
  abstained: z.boolean().describe("True when no rule is close enough: the policies don't cover the question."),
  passages: z.array(passageSchema).describe("Up to three rules, closest first. Empty when abstained."),
  message: z.string(),
});

export function registerSearchSalesPolicy(server: McpServer): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the sales policies",
      description:
        "Find the rules in the signed-in user's company's own sales policies (discounts, returns, credit terms and any document an admin added) that answer a question, by meaning, not exact words. " +
        "Returns up to three rules with their document and rule number. Answer ONLY from the rules returned and cite each one you use as (document, rule N). " +
        "If abstained is true, the policies don't cover the question: say so and suggest asking a manager; never fill the gap from general knowledge. " +
        "Each company has its own policies, so the same question can get a different rule in another company.",
      inputSchema: searchInput,
      outputSchema: searchOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ question }, ctx) => {
      try {
        // Embed outside the transaction: a model call shouldn't hold a database connection.
        const [vector] = await embed([question]);
        const found = await forTenant(ctx, (query, caller) => nearestPassages(query, caller.orgId, vector!, 3));
        const passages = aboveThreshold(found, SIMILARITY_THRESHOLD[activeEmbedder()]).map((p) => ({
          ...p,
          similarity: Math.round(p.similarity * 1000) / 1000,
        }));
        if (passages.length === 0) {
          return {
            content: [{ type: "text", text: `Abstained: no rule is close enough. ${ABSTAIN_MESSAGE}` }],
            structuredContent: { abstained: true, passages: [], message: ABSTAIN_MESSAGE },
          };
        }
        const message = "Answer from these rules only, and cite each one you use as (document, rule N).";
        const lines = passages.map((p) => `- (${p.document_id}, rule ${p.line}) [similarity ${p.similarity}] ${p.content}`);
        return {
          content: [{ type: "text", text: `${message}\n${lines.join("\n")}` }],
          structuredContent: { abstained: false, passages, message },
        };
      } catch (error) {
        logToolFailure("search_sales_policy", error, ctx);
        return toolError("The policy search is unavailable just now. Tell the user you couldn't check the policies, and don't answer from memory. Try again in a moment.");
      }
    },
  );
}

const addInput = z.object({
  document_id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "A document id is lowercase letters, digits and dashes, such as delivery-charges.")
    .describe("A short id that citations will name, such as \"delivery-charges\". Using an existing id replaces that document."),
  title: z.string().trim().min(1).max(200).optional().describe("The document's title. Defaults to the text's first \"# \" heading, then to the id."),
  // A generous schema limit, so a too-long document reaches the handler and
  // gets the clear "too large" message from splitRules() instead of a schema error.
  text: z
    .string()
    .min(1)
    .max(MAX_DOCUMENT_CHARS * 4)
    .describe(`The whole document as numbered rules, one per line ("1. ...", "2. ..."), at most ${MAX_DOCUMENT_CHARS} characters.`),
  confirmation_token: confirmationTokenSchema,
});
const addOutput = z.object({
  document_id: z.string(),
  title: z.string(),
  version: z.number().int().describe("1 for a new document; higher when it replaced an earlier version."),
  rules: z.number().int().describe("How many rules (passages) were stored."),
});

export function registerAddPolicyDocument(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add a sales policy document to the user's company, or replace the one with the same document_id. The text must be numbered rules, one per line; each rule becomes one searchable passage that search_sales_policy can cite. " +
        "Replacing removes every rule of the previous version, so the user confirms a replacement first (a form, or a confirmation_token to send back). Admins only: for a member this returns a permission error, so don't retry it. Only call it when the user has given you the document and asked to add it.",
      inputSchema: addInput,
      outputSchema: addOutput,
      // Replacing a document deletes the old version's rules (destructive);
      // the same call twice leaves the same rules (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { document_id, title, text } = args;
      if (tenantFrom(ctx).role !== "admin") return adminOnly("add or replace policy documents");
      // Step 16: replacing a document deletes its old rules, so the admin
      // types the document id to confirm. Adding a new one needs no confirmation.
      let existing: { version: number } | undefined;
      try {
        [existing] = await forTenant(ctx, (query, caller) =>
          query<{ version: number }>("select version from policy_documents where org_id = $1 and document_id = $2", [caller.orgId, document_id]),
        );
      } catch (error) {
        logToolFailure("add_policy_document", error, ctx);
        return toolError("Nothing was saved: the database could not be reached. Try again in a moment.");
      }
      if (existing) {
        const confirmation = await requireConfirmation(ctx, {
          tool: "add_policy_document",
          args,
          phrase: document_id,
          summary: `This replaces the policy document "${document_id}" (version ${existing.version}): every rule of the current version is deleted and replaced by the new text.`,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an input_required or refusal result, not this tool's output shape
        if (confirmation) return confirmation as any;
      }
      let passages;
      try {
        passages = splitRules(text);
      } catch (error) {
        if (error instanceof DocumentFormatError) return toolError(`Nothing was saved. ${error.message}`);
        throw error;
      }
      const docTitle = title ?? documentTitle(text) ?? document_id;
      try {
        // Embed first, outside the transaction; then swap the old version for
        // the new one in ONE transaction, so a search never sees a mix.
        const embeddings = await embed(passages.map((p) => p.content));
        const version = await forTenant(
          ctx,
          (query, caller) => replaceDocument(query, caller.orgId, { documentId: document_id, title: docTitle, passages, embeddings }, caller.userId),
          { write: true },
        );
        const output = { document_id, title: docTitle, version, rules: passages.length };
        return {
          content: [{ type: "text", text: `Saved "${docTitle}" (${document_id}) version ${version} with ${passages.length} rules. search_sales_policy can now cite them.` }],
          structuredContent: output,
        };
      } catch (error) {
        logToolFailure("add_policy_document", error, ctx);
        return toolError("The document was not saved: the embeddings model or the database could not be reached. Nothing changed. Try again in a moment.");
      }
    },
  );
}
