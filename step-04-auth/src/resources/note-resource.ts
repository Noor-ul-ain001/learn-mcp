import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { getNote, listNotes, noteIdSchema, type Note } from "../notes-store";
import { callerFrom } from "../caller";
import { logToolFailure } from "../tool-errors";

/**
 * Each note is also a resource at note://{id}.
 *
 * A tool is picked by the model; a resource is picked by the app or the
 * user, who attaches it to the chat (like attaching a file). The resource's
 * content is the note's text, so the model reads it as context without
 * calling a tool.
 *
 * Both list and read use the verified caller, so a user only ever sees their
 * own notes here, exactly as with the tools.
 */

const NOTE_URI_PREFIX = "note://";
export const noteUri = (id: string) => `${NOTE_URI_PREFIX}${id}`;

// resources/list shows at most this many notes, oldest first. The notes tools
// can page through the rest.
const LIST_LIMIT = 50;

function noteText(note: Note): string {
  const tags = note.tags.length > 0 ? `\nTags: ${note.tags.join(", ")}` : "";
  return `${note.title}\nCreated: ${note.createdAt}${tags}\n\n${note.body}`;
}

export function registerNoteResource(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async (ctx) => {
        try {
          const { notes } = await listNotes(env.NOTES, callerFrom(ctx), LIST_LIMIT);
          return {
            resources: notes.map((n) => ({
              uri: noteUri(n.id),
              name: n.id,
              title: n.title,
              description: n.tags.length > 0 ? `Note tagged ${n.tags.join(", ")}` : "Note",
              mimeType: "text/plain",
            })),
          };
        } catch (error) {
          logToolFailure("resources/list", error);
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            "The notes storage could not be reached, so the notes could not be listed. Try again in a moment.",
          );
        }
      },
    }),
    {
      title: "Note",
      description: "One saved note: its title, creation time, tags and text. Attach it to give the model the note as context.",
      mimeType: "text/plain",
    },
    async (uri, variables, ctx) => {
      const parsed = noteIdSchema.safeParse(variables.id);
      if (!parsed.success) {
        throw new ResourceNotFoundError(uri.href, `${uri.href} is not a note. Note URIs look like note://n_0mxea2a96_003daca0.`);
      }
      let note: Note | null;
      try {
        note = await getNote(env.NOTES, callerFrom(ctx), parsed.data);
      } catch (error) {
        logToolFailure("resources/read", error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `${uri.href} could not be read just now. Try again in a moment.`,
        );
      }
      if (!note) {
        throw new ResourceNotFoundError(uri.href, `No note exists at ${uri.href}. List the resources again to see the current notes.`);
      }
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: noteText(note) }] };
    },
  );
}
