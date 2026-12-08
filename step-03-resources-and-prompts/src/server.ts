import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes";
import { registerNoteResource } from "./resources/note-resource";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a fresh MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own registered tools. Nothing here may be cached
 * in module scope: a Worker isolate serves many requests at once, and anything
 * shared between them could leak one caller's data into another's reply.
 * Data that must outlive a request (the notes) goes in Workers KV.
 *
 * The notifier comes from the handler. create_note and delete_note use it to
 * tell clients with an open subscriptions/listen stream that the note://
 * resource list changed.
 */
export function createServer(notifier: ServerNotifier): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, notifier);
  registerDeleteNote(server, notifier);

  registerNoteResource(server);
  registerSummarizeNotesPrompt(server);

  return server;
}
