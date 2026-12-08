import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { tagSchema } from "../notes-store";

/**
 * summarize_notes: a prompt, the third MCP primitive.
 *
 * A tool is picked by the model and a resource by the app or user; a prompt
 * is picked by the person, usually from a slash-command or "+" menu. Getting
 * a prompt does nothing on the server: it only returns messages that start
 * the conversation. The model then does the work with the notes tools.
 */

// Prompt arguments always arrive as strings, so the tag is a string here and
// checked with the same rules create_note uses.
const argsSchema = z.object({
  tag: tagSchema
    .optional()
    .describe("Optional: only summarize notes with this tag, for example karachi-foods. Leave empty for all notes."),
});

function instructions(tag: string | undefined): string {
  const scope = tag
    ? `Only include notes tagged "${tag}". Skip every other note.`
    : "Include every note.";
  return [
    `Summarize my saved sales notes. ${scope}`,
    "",
    "How to do it:",
    "1. Call list_notes to see the notes with their IDs, titles and tags. If the result has a nextCursor, call list_notes again with it until there are no more pages.",
    "2. Read the text of each note you include, with get_note (or the note://{id} resource, if it is already attached).",
    "3. Write a short summary grouped by customer or tag. For each group, say what was asked, any dates or amounts, and the next step, and give the note IDs you used.",
    "4. End with a list of follow-ups that have a date, soonest first.",
    "",
    "Use only what the notes say: do not invent customers, dates or amounts. " +
      (tag
        ? `If no note is tagged "${tag}", say so and list the tags that do exist.`
        : "If there are no notes, say so and suggest create_note."),
    "Do not create, change or delete any note while summarizing.",
  ].join("\n");
}

export function registerSummarizeNotesPrompt(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarize the saved sales notes, grouped by customer, with follow-ups. Optionally only the notes with one tag.",
      argsSchema,
    },
    ({ tag }) => ({
      description: tag ? `Summarize the notes tagged ${tag}` : "Summarize all notes",
      messages: [{ role: "user", content: { type: "text", text: instructions(tag) } }],
    }),
  );
}
