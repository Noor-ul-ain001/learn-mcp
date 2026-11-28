import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Ek note KV mein is shape mein save hota hai (key: "note:<id>").
const Note = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  customer: z.string().optional(),
  createdAt: z.string(),
});
type Note = z.infer<typeof Note>;

// list_notes ke liye title aur date KV metadata mein bhi rakhte hain,
// taake list karte waqt har note alag se parhna na pare.
type NoteMeta = { title: string; customer?: string; createdAt: string };

const key = (id: string) => `note:${id}`;

// Model ke liye saaf, recoverable error (throw nahi karte).
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Factory: har request par naya McpServer banta hai aur tools register hote hain.
// Server stateless hai: notes KV mein hain, Worker ki memory mein kuch nahi rakha jata.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.2.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the sales rep's saved account notes (newest first within each page), showing each note's id, title, customer and date (not the full text). Use this to browse notes or to find a note's id before calling get_note or delete_note. Returns up to `limit` notes; pass `cursor` from the previous result to get the next page.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20).describe("How many notes to return (1-50). Default 20."),
        cursor: z.string().max(500).optional().describe("The nextCursor value from a previous list_notes call, to get the next page."),
      }),
      outputSchema: z.object({
        notes: z.array(z.object({ id: z.string(), title: z.string(), customer: z.string().optional(), createdAt: z.string() })),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, cursor }) => {
      const page = await env.NOTES.list<NoteMeta>({ prefix: "note:", limit, cursor });
      const notes = page.keys
        .map((k) => ({ id: k.name.slice("note:".length), ...(k.metadata as NoteMeta) }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const nextCursor = page.list_complete ? undefined : page.cursor;
      const summary =
        notes.length === 0
          ? "No notes saved yet."
          : `Found ${notes.length} note(s):\n` +
            notes.map((n) => `- ${n.title}${n.customer ? ` (${n.customer})` : ""} [id: ${n.id}]`).join("\n") +
            (nextCursor ? "\nMore notes available: call list_notes again with the nextCursor." : "");
      return { content: [{ type: "text", text: summary }], structuredContent: { notes, nextCursor } };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Returns the full text of one account note by its id. Use this when the user wants to read or quote a specific note. If you don't know the id, call list_notes first.",
      inputSchema: z.object({
        id: z.uuid().describe("The note's id, as returned by list_notes or create_note."),
      }),
      outputSchema: Note,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const note = await env.NOTES.get<Note>(key(id), "json");
      if (!note) {
        return toolError(`No note found with id ${id}. Call list_notes to see the ids that exist.`);
      }
      const text = `📝 ${note.title}${note.customer ? ` (${note.customer})` : ""}\n${note.body}\nSaved: ${note.createdAt}`;
      return { content: [{ type: "text", text }], structuredContent: note };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a new note",
      description:
        "Saves a new account note for a sales rep, for example 'Called Ali at Karachi Foods, wants a price list on Friday'. Use this when the user asks to note, record or remember something about a customer. Returns the new note's id.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(120).describe("A short headline for the note, e.g. 'Karachi Foods wants price list'."),
        body: z.string().trim().min(1).max(2000).describe("The full note text."),
        customer: z.string().trim().min(1).max(100).optional().describe("The customer company this note is about, e.g. 'Karachi Foods'."),
      }),
      outputSchema: Note,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, body, customer }) => {
      const note: Note = { id: crypto.randomUUID(), title, body, customer, createdAt: new Date().toISOString() };
      const metadata: NoteMeta = { title, customer, createdAt: note.createdAt };
      await env.NOTES.put(key(note.id), JSON.stringify(note), { metadata });
      return {
        content: [{ type: "text", text: `✅ Saved note "${title}" (id: ${note.id}).` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one account note by its id. This cannot be undone, so only use it when the user clearly asks to delete that note. If you don't know the id, call list_notes first.",
      inputSchema: z.object({
        id: z.uuid().describe("The id of the note to delete, as returned by list_notes."),
      }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get(key(id));
      if (existing === null) {
        return toolError(`No note found with id ${id}, so nothing was deleted. Call list_notes to see the ids that exist.`);
      }
      await env.NOTES.delete(key(id));
      return {
        content: [{ type: "text", text: `🗑️ Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}

// Handler sirf ek dafa banta hai (jab Worker start hota hai). Default route /mcp hai.
const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
