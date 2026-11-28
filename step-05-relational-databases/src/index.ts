import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createAuth, currentRole, ORG_CLAIM, type Role } from "./auth";
import { withDb } from "./db";
import { consentPage, signInPage } from "./pages";
import {
  answerQuestion,
  compareDesigns,
  COMPARISON_NAMES,
  describeSchema,
  QUESTION_NAMES,
  QUESTIONS,
  rowsToText,
} from "./sales";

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
// ───────────── Helpers ─────────────

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Database ka error model ko saaf, recoverable shakal mein: andar ki tafseel (host, SQL) log mein, model ko nahi.
async function dbTool<T>(fn: () => Promise<T>): Promise<T | ReturnType<typeof toolError>> {
  try {
    return await fn();
  } catch (err) {
    console.error("database error", err);
    return toolError("The sales database could not be reached or the query failed. Try again in a moment.");
  }
}

// Ek result row: column naam -> value. z.record "propertyNames" banata hai jo kuch clients nahi samajhte
// (Inspector "schema portability" warning deta hai), is liye catchall, jo sirf additionalProperties banata hai.
const Row = z.object({}).catchall(z.union([z.string(), z.number(), z.null()]));


function createServer(ctx: McpRequestContext): McpServer {
  const caller = callerFrom(ctx);
  const server = new McpServer({ name: "learn-mcp-step-05", version: "0.5.0" });

  // Teeno tools read-only hain, aur har query sirf caller.orgId (verified token se) ki rows parhti hai.

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the sales database: its tables (categories, products, customers, orders, order_items), their columns and types, primary keys, foreign keys, UNIQUE and CHECK constraints, and how many rows the signed-in user's company has in each. Use this when the user asks how the data is organized, what a table or key means, or to explain the database design.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            rowsInYourCompany: z.number(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            constraints: z.array(z.object({ name: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      dbTool(async () => {
        const tables = await withDb((db) => describeSchema(db, caller.orgId));
        const text = tables
          .map(
            (t) =>
              `${t.table} (${t.rowsInYourCompany} rows in your company)\n` +
              `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " NOT NULL"}`).join(", ")}\n` +
              t.constraints.map((c) => `  ${c.definition}`).join("\n"),
          )
          .join("\n\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { tables } };
      }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed business questions about the signed-in user's company sales, using a reviewed SQL query: " +
        QUESTION_NAMES.map((n) => `${n} (${QUESTIONS[n].description})`).join("; ") +
        ". All amounts are in Pakistani rupees (PKR). Use this for questions about revenue, products, customers, cities or prices. Pick the closest question; if none fits, say so instead of guessing.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which business question to answer."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("How many rows for ranked questions (top_products, best_customers, slow_moving_products). Default 10."),
      }),
      outputSchema: z.object({ question: z.string(), title: z.string(), rows: z.array(Row) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, limit }) =>
      dbTool(async () => {
        const rows = await withDb((db) => answerQuestion(db, caller.orgId, question, limit));
        const { title } = QUESTIONS[question];
        const text = rows.length ? `${title} (amounts in PKR):\n${rowsToText(rows)}` : `${title}: your company has no sales data for this yet.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { question, title, rows } };
      }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare spreadsheet and database",
      description:
        "Runs the same question against the old flat sales spreadsheet (staging.flat_sales) and the normalized tables, and lists the differences and the anomalies the flat design causes. Comparisons: customer_cities (why a customer has two cities), customer_emails, product_prices (list price vs sale price), revenue_total. Use this when the user asks why the spreadsheet was wrong, or why the database is designed this way.",
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("Which question to run on both designs."),
      }),
      outputSchema: z.object({
        comparison: z.string(),
        title: z.string(),
        flat: z.array(Row),
        normalized: z.array(Row),
        findings: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ comparison }) =>
      dbTool(async () => {
        const result = await withDb((db) => compareDesigns(db, caller.orgId, comparison));
        const text =
          `${result.title}\n\nOld spreadsheet:\n${rowsToText(result.flat)}\n\nNormalized tables (your company):\n${rowsToText(result.normalized)}\n\n` +
          `Findings:\n${result.findings.map((f) => `- ${f}`).join("\n") || "- No differences."}`;
        return { content: [{ type: "text" as const, text }], structuredContent: result };
      }),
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
  if (pathname === "/") return new Response("Noor's MCP server (step 05). Connect your MCP client to /mcp.", { headers: { "Content-Type": "text/plain" } });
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
