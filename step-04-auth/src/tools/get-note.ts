import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getNote, noteIdSchema, noteSchema, type Note } from "../notes-store";
import { callerFrom } from "../caller";
import { logToolFailure, toolError } from "../tool-errors";

const inputSchema = z.object({ id: noteIdSchema });

export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Read one note in full (ID, title, text, tags and creation time) by its ID. " +
        "If you don't know the ID, use list_notes to find it first.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ id }, ctx) => {
      const caller = callerFrom(ctx);
      let note: Note | null;
      try {
        note = await getNote(env.NOTES, caller, id);
      } catch (error) {
        // KV was unreachable, or the stored note could not be read.
        logToolFailure("get_note", error);
        return toolError(
          `Note ${id} could not be read just now. Try get_note again in a moment; if it keeps failing, use list_notes to check the note still exists.`,
        );
      }
      if (!note) {
        return toolError(`No note has the ID ${id}. Use list_notes to see the valid IDs.`);
      }
      const tags = note.tags.length > 0 ? `, tags: ${note.tags.join(", ")}` : "";
      return {
        content: [{ type: "text", text: `${note.title} (${note.id}, created ${note.createdAt}${tags})\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );
}
