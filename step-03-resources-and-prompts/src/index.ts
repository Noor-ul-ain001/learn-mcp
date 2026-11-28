import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Ek note KV mein is shape mein save hota hai (key: "note:<id>").
const Note = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  customer: z.string().optional(),
  tags: z.array(z.string()).optional(),
  createdAt: z.string(),
});
type Note = z.infer<typeof Note>;

// list_notes aur resources/list ke liye title, tags aur date KV metadata mein bhi rakhte hain,
// taake list karte waqt har note alag se parhna na pare.
type NoteMeta = { title: string; customer?: string; tags?: string[]; createdAt: string };

const key = (id: string) => `note:${id}`;
const noteUri = (id: string) => `note://${id}`;

// Tag hamesha chhote huroof mein, taake "Urgent" aur "urgent" ek hi tag hon.
const Tag = z.string().trim().toLowerCase().min(1).max(30).regex(/^[a-z0-9-]+$/, "Use letters, numbers and dashes only");

// Model ke liye saaf, recoverable error (throw nahi karte).
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Ek page notes KV se (metadata ke saath), optional tag filter.
async function listNoteMetas(opts: { limit: number; cursor?: string; tag?: string }) {
  const page = await env.NOTES.list<NoteMeta>({ prefix: "note:", limit: opts.limit, cursor: opts.cursor });
  const notes = page.keys
    .map((k) => ({ id: k.name.slice("note:".length), ...(k.metadata as NoteMeta) }))
    .filter((n) => !opts.tag || n.tags?.includes(opts.tag))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}

function noteText(note: Note): string {
  const tags = note.tags?.length ? `\nTags: ${note.tags.join(", ")}` : "";
  return `📝 ${note.title}${note.customer ? ` (${note.customer})` : ""}\n${note.body}${tags}\nSaved: ${note.createdAt}`;
}

// Factory: har request par naya McpServer banta hai aur tools, resources aur prompt register hote hain.
// Server stateless hai: notes KV mein hain, Worker ki memory mein kuch nahi rakha jata.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.3.0" });

  // ───────────── TOOLS (model khud chunta hai kab chalana hai) ─────────────

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the sales rep's saved account notes (newest first within each page), showing each note's id, title, customer, tags and date (not the full text). Use this to browse notes, to filter by a tag, or to find a note's id before calling get_note or delete_note. Pass `cursor` from the previous result to get the next page.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20).describe("How many notes to return (1-50). Default 20."),
        cursor: z.string().max(500).optional().describe("The nextCursor value from a previous list_notes call, to get the next page."),
        tag: Tag.optional().describe("Only return notes with this tag, e.g. 'follow-up'."),
      }),
      outputSchema: z.object({
        notes: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            customer: z.string().optional(),
            tags: z.array(z.string()).optional(),
            createdAt: z.string(),
          }),
        ),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, cursor, tag }) => {
      const { notes, nextCursor } = await listNoteMetas({ limit, cursor, tag });
      const summary =
        notes.length === 0
          ? tag
            ? `No notes tagged "${tag}" on this page.`
            : "No notes saved yet."
          : `Found ${notes.length} note(s):\n` +
            notes
              .map((n) => `- ${n.title}${n.customer ? ` (${n.customer})` : ""}${n.tags?.length ? ` #${n.tags.join(" #")}` : ""} [id: ${n.id}]`)
              .join("\n") +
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
      return { content: [{ type: "text", text: noteText(note) }], structuredContent: note };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a new note",
      description:
        "Saves a new account note for a sales rep, for example 'Called Ali at Karachi Foods, wants a price list on Friday'. Use this when the user asks to note, record or remember something about a customer. Add tags such as 'follow-up' or 'payment' when they fit. Returns the new note's id.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(120).describe("A short headline for the note, e.g. 'Karachi Foods wants price list'."),
        body: z.string().trim().min(1).max(2000).describe("The full note text."),
        customer: z.string().trim().min(1).max(100).optional().describe("The customer company this note is about, e.g. 'Karachi Foods'."),
        tags: z.array(Tag).max(5).optional().describe("Up to 5 short tags, e.g. ['follow-up', 'pricing']."),
      }),
      outputSchema: Note,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, body, customer, tags }) => {
      const uniqueTags = tags?.length ? [...new Set(tags)] : undefined;
      const note: Note = { id: crypto.randomUUID(), title, body, customer, tags: uniqueTags, createdAt: new Date().toISOString() };
      const metadata: NoteMeta = { title, customer, tags: uniqueTags, createdAt: note.createdAt };
      await env.NOTES.put(key(note.id), JSON.stringify(note), { metadata });
      // Naya resource ban gaya: jo clients sun rahe hain unhein batao ke resource list badal gayi.
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `✅ Saved note "${title}" (id: ${note.id}, resource: ${noteUri(note.id)}).` }],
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
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `🗑️ Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  // ───────────── RESOURCE (app ya user chunta hai, chat mein attach karta hai) ─────────────

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: har note ek resource (pehle 100 notes).
      list: async () => {
        const { notes } = await listNoteMetas({ limit: 100 });
        return {
          resources: notes.map((n) => ({
            uri: noteUri(n.id),
            name: n.id,
            title: n.customer ? `${n.title} (${n.customer})` : n.title,
            description: n.tags?.length ? `Tags: ${n.tags.join(", ")}` : undefined,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "One saved account note, as plain text. Attach it to a chat to give the model that note's full content.",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      const noteId = Array.isArray(id) ? id[0] : id;
      const note = noteId ? await env.NOTES.get<Note>(key(noteId), "json") : null;
      if (!note) {
        // resources/read ke liye "nahi mila" ek protocol error hai.
        throw new Error(`Resource not found: ${uri.href}`);
      }
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: noteText(note) }] };
    },
  );

  // ───────────── PROMPT (insaan slash menu se chunta hai) ─────────────

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Asks the model to summarize your account notes, optionally only the ones with a given tag.",
      argsSchema: z.object({
        tag: z.string().max(30).optional().describe("Only summarize notes with this tag, e.g. 'follow-up'. Leave empty for all notes."),
      }),
    },
    ({ tag }) => {
      const scope = tag ? `the notes tagged "${tag.trim().toLowerCase()}"` : "all my notes";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Summarize ${scope}.\n\n` +
                `First call the list_notes tool${tag ? ` with tag "${tag.trim().toLowerCase()}"` : ""} to find them ` +
                `(follow nextCursor until there are no more pages). Then read each note in full with get_note, ` +
                `or from its note://{id} resource if it is attached. ` +
                `Group the summary by customer, list any follow-ups with their dates, and finish with the three most urgent actions. ` +
                `Only use what the notes say; if there are no notes, say so.`,
            },
          },
        ],
      };
    },
  );

  return server;
}

// Handler sirf ek dafa banta hai (jab Worker start hota hai). Default route /mcp hai.
// handler.notify se tools list-changed notifications bhejte hain.
const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
