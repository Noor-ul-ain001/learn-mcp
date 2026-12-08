import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callerFrom } from "../caller";
import { readOnly } from "../db";
import { QUESTION_IDS, QUESTIONS } from "../sales/questions";
import { rowSchema, tableText, type Row } from "../sales/table-result";
import { logToolFailure, toolError } from "../tool-errors";

const DEFAULT_LIMIT = 10;

const inputSchema = z.object({
  question: z
    .enum(QUESTION_IDS)
    .describe(QUESTION_IDS.map((id) => `${id}: ${QUESTIONS[id].meaning}`).join("; ")),
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Only count orders from this calendar year, for example 2026. Leave out for all years. Not used by inactive_customers or recent_orders."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe(`How many rows for ranked questions (top_products, best_customers, slow_products, inactive_customers, recent_orders). Default ${DEFAULT_LIMIT}.`),
});

const outputSchema = z.object({
  question: z.enum(QUESTION_IDS),
  title: z.string().describe("What the table shows."),
  year: z.number().int().nullable().describe("The year filter applied, or null for all years."),
  columns: z.array(z.string()).describe("Column names, in display order."),
  rows: z.array(rowSchema).describe("The answer. Amounts are in the company's own currency (the data stores none)."),
});
type Output = z.infer<typeof outputSchema>;

export function registerAnswerBusinessQuestion(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed sales questions about the signed-in user's own company, from its orders in the sales database. " +
        "Use this for revenue, best customers, top or slow products, price changes, revenue by category or city, average order value, " +
        "customers to follow up, and recent orders. Pick the closest question; it can't run other queries. " +
        "To explain how the data is organised use describe_schema; to explain why the old spreadsheet was wrong use compare_designs.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ question, year, limit }, ctx) => {
      // The company comes from the verified token, never from the arguments.
      const caller = callerFrom(ctx);
      const definition = QUESTIONS[question];
      const values = { year: year ?? null, limit: limit ?? DEFAULT_LIMIT };
      const params = [caller.orgId, ...definition.params.map((name) => values[name])];

      let rows: Row[];
      try {
        rows = await readOnly((query) => query<Row>(definition.sql, params));
      } catch (error) {
        logToolFailure("answer_business_question", error);
        return toolError("The sales database could not be reached just now. Try answer_business_question again in a moment.");
      }

      const output: Output = {
        question,
        title: definition.title,
        year: definition.params.includes("year") ? values.year : null,
        columns: definition.columns,
        rows,
      };
      const heading = `${definition.title}${output.year ? ` in ${output.year}` : ""}: ${rows.length} row(s).`;
      const empty =
        rows.length === 0
          ? " Your company has no matching sales. If it has no sales at all yet, the sample data can be copied in with npm run db:seed (see NOTES.md)."
          : "";
      return {
        content: [{ type: "text", text: tableText(heading + empty, definition.columns, rows) }],
        structuredContent: output,
      };
    },
  );
}
