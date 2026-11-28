import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, ResourceTemplate, type McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createAuth, currentRole, ORG_CLAIM, type Role } from "./auth";
import { consentPage, signInPage } from "./pages";

// ───────────── Auth (module level par ek dafa) ─────────────

const auth = createAuth({ db: env.AUTH_DB, baseURL: env.BASE_URL, secret: env.BETTER_AUTH_SECRET });
const MCP_RESOURCE = `${env.BASE_URL}/mcp`;

/** Har request ka "kaun hai": sirf verified token aur database se, kabhi tool argument se nahi. */
type Caller = { userId: string; orgId: string; role: Role };

function callerFrom(ctx: McpRequestContext): Caller {
  const extra = ctx.authInfo?.extra as Partial<Caller> | undefined;
  if (!extra?.userId || !extra.orgId || !extra.role) {
    // /mcp hamesha requireMcpAuth ke peeche hai, is liye yeh kabhi nahi hona chahiye.
    throw new Error("Unauthenticated MCP request reached the server");
  }
  return { userId: extra.userId, orgId: extra.orgId, role: extra.role };
}

// ───────────── Notes data ─────────────

const Note = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  customer: z.string().optional(),
  tags: z.array(z.string()).optional(),
  createdAt: z.string(),
});
type Note = z.infer<typeof Note>;
type NoteMeta = { title: string; customer?: string; tags?: string[]; createdAt: string };

// Har KV key company aur user se shuru hoti hai, taake har user sirf apne notes dekhe.
const userPrefix = (c: Caller) => `org:${c.orgId}:user:${c.userId}:note:`;
const key = (c: Caller, id: string) => `${userPrefix(c)}${id}`;
const noteUri = (id: string) => `note://${id}`;

const Tag = z.string().trim().toLowerCase().min(1).max(30).regex(/^[a-z0-9-]+$/, "Use letters, numbers and dashes only");

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

async function listNoteMetas(c: Caller, opts: { limit: number; cursor?: string; tag?: string }) {
  const prefix = userPrefix(c);
  const page = await env.NOTES.list<NoteMeta>({ prefix, limit: opts.limit, cursor: opts.cursor });
  const notes = page.keys
    .map((k) => ({ id: k.name.slice(prefix.length), ...(k.metadata as NoteMeta) }))
    .filter((n) => !opts.tag || n.tags?.includes(opts.tag))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}

function noteText(note: Note): string {
  const tags = note.tags?.length ? `\nTags: ${note.tags.join(", ")}` : "";
  return `📝 ${note.title}${note.customer ? ` (${note.customer})` : ""}\n${note.body}${tags}\nSaved: ${note.createdAt}`;
}

// ───────────── MCP server (har request par naya) ─────────────

function createServer(ctx: McpRequestContext): McpServer {
  const caller = callerFrom(ctx);
  const server = new McpServer({ name: "learn-mcp-step-04", version: "0.4.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the signed-in sales rep's own account notes (newest first within each page), showing each note's id, title, customer, tags and date (not the full text). Use this to browse notes, to filter by a tag, or to find a note's id before calling get_note or delete_note. Pass `cursor` from the previous result to get the next page.",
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
      const { notes, nextCursor } = await listNoteMetas(caller, { limit, cursor, tag });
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
        "Returns the full text of one of the signed-in user's account notes by its id. Use this when the user wants to read or quote a specific note. If you don't know the id, call list_notes first.",
      inputSchema: z.object({
        id: z.uuid().describe("The note's id, as returned by list_notes or create_note."),
      }),
      outputSchema: Note,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const note = await env.NOTES.get<Note>(key(caller, id), "json");
      if (!note) {
        // Kisi aur user ka note bhi "nahi mila" hi lagta hai: doosre user ke notes ka pata bhi nahi chalta.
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
        "Saves a new account note for the signed-in sales rep, for example 'Called Ali at Karachi Foods, wants a price list on Friday'. Use this when the user asks to note, record or remember something about a customer. Add tags such as 'follow-up' or 'payment' when they fit. Returns the new note's id.",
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
      await env.NOTES.put(key(caller, note.id), JSON.stringify(note), { metadata });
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
        "Permanently deletes one of the signed-in user's account notes by its id. This cannot be undone, so only use it when the user clearly asks to delete that note. If you don't know the id, call list_notes first.",
      inputSchema: z.object({
        id: z.uuid().describe("The id of the note to delete, as returned by list_notes."),
      }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get(key(caller, id));
      if (existing === null) {
        return toolError(`No note found with id ${id}, so nothing was deleted. Call list_notes to see the ids that exist.`);
      }
      await env.NOTES.delete(key(caller, id));
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `🗑️ Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  // Sirf admin: company ke members aur un ke roles.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin)",
      description:
        "Lists the people in the signed-in user's company with their roles. Only company admins may use this; for members it returns a permission error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      // Role har request par database se aata hai (callerFrom), token mein likhe role par bharosa nahi.
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only company admins can list members. Ask an admin of your company.");
      }
      const { results } = await env.AUTH_DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ? ORDER BY m.createdAt`,
      )
        .bind(caller.orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string }>();
      const members = results.map((r) => ({ ...r, joinedAt: String(r.joinedAt) }));
      const text = `Your company has ${members.length} member(s):\n` + members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { members } };
    },
  );

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const { notes } = await listNoteMetas(caller, { limit: 100 });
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
      description: "One of your saved account notes, as plain text. Attach it to a chat to give the model that note's full content.",
      mimeType: "text/plain",
      // Jawab user par depend karta hai: koi shared cache ise doosre user ko na de.
      cacheHint: { cacheScope: "private" },
    },
    async (uri, { id }) => {
      const noteId = Array.isArray(id) ? id[0] : id;
      const note = noteId ? await env.NOTES.get<Note>(key(caller, noteId), "json") : null;
      if (!note) throw new Error(`Resource not found: ${uri.href}`);
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: noteText(note) }] };
    },
  );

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
      const t = tag?.trim().toLowerCase();
      const scope = t ? `the notes tagged "${t}"` : "all my notes";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Summarize ${scope}.\n\n` +
                `First call the list_notes tool${t ? ` with tag "${t}"` : ""} to find them ` +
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

// Handler ek dafa; har request par factory naya server banati hai.
const handler = createMcpHandler(createServer);

// /mcp: pehle token verify (signature, issuer, audience, expiry), phir company membership aur role database se.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = claims.sub;
    const orgId = claims[ORG_CLAIM];
    if (typeof userId !== "string" || typeof orgId !== "string") {
      return jsonRpcError(401, "The access token has no user or company. Reconnect the connector.");
    }
    // Membership aur role har request par: hataya gaya user agle hi call par ruk jata hai.
    const role = await currentRole(env.AUTH_DB, orgId, userId);
    if (!role) return jsonRpcError(403, "You are no longer a member of this company.");
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    return handler.fetch(request, {
      authInfo: {
        token: "",
        clientId: String(claims.azp ?? ""),
        scopes,
        expiresAt: claims.exp,
        resource: new URL(MCP_RESOURCE),
        extra: { userId, orgId, role } satisfies Caller,
      },
    });
  },
  { resource: MCP_RESOURCE, issuer: `${env.BASE_URL}/api/auth` },
);

function jsonRpcError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status });
}

// CORS: browser mein chalne wale MCP clients (jaise MCP Inspector) ko /mcp, discovery aur token
// endpoints tak pahunchne do. Yeh routes cookies nahi, Bearer token use karte hain, is liye "*" mehfooz hai
// (credentials allow nahi). Sign-in, sign-up aur consent jaan boojh kar is list mein NAHI: woh cookie wale hain.
const CORS_PATHS = ["/mcp", "/api/auth/oauth2/token", "/api/auth/oauth2/register", "/api/auth/jwks"];
const isCorsPath = (p: string) => CORS_PATHS.includes(p) || p.startsWith("/.well-known/");
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, DPoP, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};
function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS_HEADERS)) out.headers.set(k, v);
  return out;
}

async function route(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/mcp") return protectedMcp(request);
  // OAuth discovery (/.well-known/...) aur auth API (/api/auth/...) Better Auth sambhalta hai.
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return auth.handler(request);
  if (pathname === "/sign-in") return signInPage();
  if (pathname === "/consent") return consentPage();
  if (pathname === "/") return new Response("Noor's MCP server (step 04). Connect your MCP client to /mcp.", { headers: { "Content-Type": "text/plain" } });
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (!isCorsPath(pathname)) return route(request);
    // Preflight: token ke baghair hi jawab do (browser OPTIONS mein Authorization nahi bhejta).
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    return withCors(await route(request));
  },
} satisfies ExportedHandler<Env>;
