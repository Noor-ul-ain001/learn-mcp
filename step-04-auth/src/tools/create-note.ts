import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createNote, noteSchema, tagSchema, type Note } from "../notes-store";
import { callerFrom } from "../caller";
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
  tags: z
    .array(tagSchema)
    .max(5, "A note can have at most 5 tags. Keep the most useful ones.")
    .default([])
    .describe(
      "Optional labels for finding the note later, up to 5, for example [\"karachi-foods\", \"follow-up\"]. " +
        "Use the customer's name in lowercase with hyphens as a tag when the note is about a customer.",
    ),
});

export function registerCreateNote(server: McpServer, notifier: ServerNotifier): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title, text and optional tags. Returns the new note, including the ID that get_note and delete_note need. " +
        "Each call creates another note; it does not change an existing one.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body, tags }, ctx) => {
      const caller = callerFrom(ctx);
      let note: Note;
      try {
        // Repeated tags are dropped, so ["a", "a"] is saved as ["a"].
        note = await createNote(env.NOTES, caller, title, body, [...new Set(tags)]);
      } catch (error) {
        logToolFailure("create_note", error);
        // Creating is not idempotent: a blind retry could save the note twice.
        return toolError(
          `The notes storage could not be reached, so the note "${title}" may not have been saved. ` +
            "Call list_notes to check whether it exists before trying create_note again.",
        );
      }
      // A new note is a new note:// resource, so tell listening clients that
      // the resource list changed.
      notifier.resourcesChanged();
      const tagText = note.tags.length > 0 ? ` Tags: ${note.tags.join(", ")}.` : "";
      return {
        content: [{ type: "text", text: `Created note ${note.id}: "${note.title}".${tagText}` }],
        structuredContent: note,
      };
    },
  );
}
