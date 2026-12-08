import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { listNotes, noteSummarySchema, type NoteSummary } from "../notes-store";
import { callerFrom } from "../caller";
import { logToolFailure, toolError } from "../tool-errors";

const inputSchema = z.object({
  limit: z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit can be at most 50. Use nextCursor to page through more notes.")
    .default(20)
    .describe("How many notes to return, from 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024, "That cursor is too long to be valid. Call list_notes without a cursor to start again.")
    .optional()
    .describe("Leave this out for the first page. To get the next page, pass the nextCursor from the previous result."),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("The notes on this page, oldest first, without their text."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page. Null when there are no more notes."),
});

const RESTART_HINT = "Call list_notes without a cursor to start again from the first page.";

export function registerListNotes(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the saved notes, oldest first, with each note's ID, title, tags and creation time (not its text). " +
        "Use this to find a note's ID or to see what notes exist. To read one note's text, use get_note.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit, cursor }, ctx) => {
      const caller = callerFrom(ctx);
      let output: { notes: NoteSummary[]; nextCursor: string | null };
      try {
        output = await listNotes(env.NOTES, caller, limit, cursor);
      } catch (error) {
        logToolFailure("list_notes", error);
        // With a cursor, the most likely cause is a stale or made-up cursor.
        return toolError(
          cursor
            ? `That cursor could not be used: it may be out of date or not from list_notes. ${RESTART_HINT}`
            : "The notes storage could not be reached. Try list_notes again in a moment.",
        );
      }

      // A real nextCursor always leads to more notes, so an empty page after a
      // cursor means the cursor was not a valid one.
      if (cursor && output.notes.length === 0) {
        return toolError(`No notes were found for that cursor: it may be out of date or not from list_notes. ${RESTART_HINT}`);
      }

      const lines = output.notes.map((n) => {
        const tags = n.tags.length > 0 ? ` [${n.tags.join(", ")}]` : "";
        return `- ${n.id}: ${n.title}${tags} (${n.createdAt})`;
      });
      const summary =
        output.notes.length === 0
          ? "There are no notes yet. Use create_note to add one."
          : `${output.notes.length} note(s):\n${lines.join("\n")}` +
            (output.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "");
      return { content: [{ type: "text", text: summary }], structuredContent: output };
    },
  );
}
