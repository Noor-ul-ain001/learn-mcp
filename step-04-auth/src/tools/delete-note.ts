import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { deleteNote, noteIdSchema } from "../notes-store";
import { noteUri } from "../resources/note-resource";
import { callerFrom } from "../caller";
import { logToolFailure, toolError } from "../tool-errors";

const inputSchema = z.object({ id: noteIdSchema });

const outputSchema = z.object({
  id: z.string().describe("The ID of the note that was deleted."),
  deleted: z.literal(true).describe("Always true when the delete worked."),
});

export function registerDeleteNote(server: McpServer, notifier: ServerNotifier): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. This cannot be undone. " +
        "If you don't know the ID, use list_notes to find it first.",
      inputSchema,
      outputSchema,
      // Deleting the same note twice has no further effect, so a retry is safe.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }, ctx) => {
      const caller = callerFrom(ctx);
      let deleted: boolean;
      try {
        deleted = await deleteNote(env.NOTES, caller, id);
      } catch (error) {
        logToolFailure("delete_note", error);
        // Deleting is idempotent, so telling the model to retry is safe.
        return toolError(
          `The notes storage could not be reached, so note ${id} may not have been deleted. Try delete_note again in a moment.`,
        );
      }
      if (!deleted) {
        return toolError(`No note has the ID ${id}, so nothing was deleted. Use list_notes to see the valid IDs.`);
      }
      // The note:// resource is gone: tell clients that subscribed to it, and
      // that the resource list changed.
      notifier.resourceUpdated(noteUri(id));
      notifier.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true as const },
      };
    },
  );
}
