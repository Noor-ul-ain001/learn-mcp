import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createNote, noteSchema, type Note } from "../notes-store";
import { logToolFailure, toolError } from "../tool-errors";

const inputSchema = z.object({
  title: z
    .string({ error: "title is required: give the note a short title." })
    .trim()
    .min(1, "The title is empty. Give the note a short title, 1 to 100 characters.")
    .max(100, "The title is too long. Shorten it to 100 characters or fewer and put the rest in the body.")
    .describe("A short title for the note, 1 to 100 characters, for example \"Call Ali about the order\"."),
  body: z
    .string({ error: "body is required: give the note's text." })
    .trim()
    .min(1, "The body is empty. Give the note some text, 1 to 5,000 characters.")
    .max(5000, "The body is too long. Keep it to 5,000 characters, or split it into several notes.")
    .describe("The note's text, 1 to 5,000 characters."),
});

export function registerCreateNote(server: McpServer): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title and text. Returns the new note, including the ID that get_note and delete_note need. " +
        "Each call creates another note; it does not change an existing one.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body }) => {
      let note: Note;
      try {
        note = await createNote(env.NOTES, title, body);
      } catch (error) {
        logToolFailure("create_note", error);
        // Creating is not idempotent: a blind retry could save the note twice.
        return toolError(
          `The notes storage could not be reached, so the note "${title}" may not have been saved. ` +
            "Call list_notes to check whether it exists before trying create_note again.",
        );
      }
      return {
        content: [{ type: "text", text: `Created note ${note.id}: "${note.title}".` }],
        structuredContent: note,
      };
    },
  );
}
