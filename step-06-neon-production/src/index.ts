import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createAuth, currentRole, ORG_CLAIM, type Role } from "./auth";
import { forTenant, logDbError } from "./db";
import { createOrder, decodeCursor, GROUPS, listOrders, OrderInputError, salesSummary, type GroupBy } from "./orders";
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
    logDbError("database error", err);
    return toolError("The sales database could not be reached or the query failed. Try again in a moment.");
  }
}

// Ek result row: column naam -> value. z.record "propertyNames" banata hai jo kuch clients nahi samajhte
// (Inspector "schema portability" warning deta hai), is liye catchall, jo sirf additionalProperties banata hai.
const Row = z.object({}).catchall(z.union([z.string(), z.number(), z.null()]));

// Tareekh sirf YYYY-MM-DD, aur asal mein maujood din (2026-02-30 nahi).
const IsoDate = z.iso.date();
const Name = z.string().trim().min(1).max(200);

/** Aaj ki tareekh Pakistan ke waqt se (Stockroom ke customers wahan hain), YYYY-MM-DD. */
function todayInPakistan(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function createServer(ctx: McpRequestContext): McpServer {
  const caller = callerFrom(ctx);
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.6.0" });

  // Har query sirf caller.orgId (verified token se) ki rows parhti ya likhti hai, kabhi tool input se nahi.

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company orders, newest first, one line per order with its date, customer, number of lines, units and total (PKR). Filter by date range (from/to, inclusive), customer name or product name (exact names, any case). Returns at most `limit` orders; if nextCursor is present, call again with that cursor and the same filters for the next page. Use get_sales_summary instead for totals over many orders.",
      inputSchema: z.object({
        from: IsoDate.optional().describe("Earliest order date, YYYY-MM-DD (inclusive)."),
        to: IsoDate.optional().describe("Latest order date, YYYY-MM-DD (inclusive)."),
        customer: Name.optional().describe("Only orders from this customer, by full name, e.g. 'Karachi Foods'."),
        product: Name.optional().describe("Only orders containing this product, by full name, e.g. 'Cooking Oil 1L'."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page (1-50). Default 20."),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous list_orders call, to get the next page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({ orderNo: z.string(), orderDate: z.string(), customer: z.string(), lines: z.number(), units: z.number(), total: z.number() }),
        ),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them or widen the range.`);
      const after = cursor ? decodeCursor(cursor) : null;
      if (cursor && !after) return toolError("That cursor is not valid. Call list_orders again without a cursor to start from the first page.");
      return dbTool(async () => {
        const { orders, nextCursor } = await forTenant(caller, (db) => listOrders(db, caller.orgId, { from, to, customer, product }, limit, after));
        const text =
          orders.length === 0
            ? "No orders match these filters. Check the customer or product name (get_sales_summary lists them), or widen the date range."
            : `${orders.length} order(s), newest first (amounts in PKR):\n` +
              orders.map((o) => `- ${o.orderNo} · ${o.orderDate} · ${o.customer} · ${o.lines} line(s), ${o.units} units · ${o.total}`).join("\n") +
              (nextCursor ? "\nMore orders available: call list_orders again with nextCursor and the same filters." : "\nThis is the last page.");
        return { content: [{ type: "text" as const, text }], structuredContent: { orders, nextCursor } };
      });
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Totals for the signed-in user's company, grouped by month, product or customer: revenue (PKR), number of orders and units, plus the overall total. Optional date range (from/to, inclusive). Use this for 'how much did we sell…' questions, trends and rankings over a period; use list_orders to see individual orders.",
      inputSchema: z.object({
        group_by: z.enum(Object.keys(GROUPS) as [GroupBy, ...GroupBy[]]).describe("month, product or customer."),
        from: IsoDate.optional().describe("Earliest order date, YYYY-MM-DD (inclusive)."),
        to: IsoDate.optional().describe("Latest order date, YYYY-MM-DD (inclusive)."),
        limit: z.number().int().min(1).max(50).default(24).describe("Most groups to return (1-50). Default 24."),
      }),
      outputSchema: z.object({
        groupBy: z.string(),
        rows: z.array(Row),
        total: z.object({ revenue: z.number(), orders: z.number() }),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them or widen the range.`);
      return dbTool(async () => {
        const { rows, total } = await forTenant(caller, (db) => salesSummary(db, caller.orgId, group_by, { from, to }, limit));
        const range = from || to ? ` from ${from ?? "the start"} to ${to ?? "today"}` : "";
        const text =
          rows.length === 0
            ? `No sales${range}.`
            : `Sales by ${group_by}${range} (amounts in PKR). Total: ${total.revenue} across ${total.orders} orders.\n${rowsToText(rows, 24)}`;
        return { content: [{ type: "text" as const, text }], structuredContent: { groupBy: group_by, rows, total } };
      });
    },
  );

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
        const tables = await forTenant(caller, (db) => describeSchema(db, caller.orgId));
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
        const rows = await forTenant(caller, (db) => answerQuestion(db, caller.orgId, question, limit));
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
        const result = await forTenant(caller, (db) => compareDesigns(db, caller.orgId, comparison));
        const text =
          `${result.title}\n\nOld spreadsheet:\n${rowsToText(result.flat)}\n\nNormalized tables (your company):\n${rowsToText(result.normalized)}\n\n` +
          `Findings:\n${result.findings.map((f) => `- ${f}`).join("\n") || "- No differences."}`;
        return { content: [{ type: "text" as const, text }], structuredContent: result };
      }),
  );


  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new sales order for the signed-in user's company: one customer and 1 to 20 product lines with quantities. Each line is charged at the product's current list price, which is saved on the order so later price changes never alter it. Customer and product names must match existing ones exactly (any case); if you're unsure, check them first with get_sales_summary (group_by customer or product). Only use this when the user clearly asks to record or place an order. Returns the new order number and total (PKR).",
      inputSchema: z.object({
        customer: Name.describe("The customer's full name, e.g. 'Karachi Foods'."),
        order_date: IsoDate.optional().describe("Order date, YYYY-MM-DD. Defaults to today (Pakistan time). Can't be in the future."),
        items: z
          .array(
            z.object({
              product: Name.describe("The product's full name, e.g. 'Basmati Rice 5kg'."),
              quantity: z.number().int().min(1).max(10_000).describe("Units ordered, 1-10000."),
            }),
          )
          .min(1)
          .max(20)
          .describe("The order lines, one per product."),
      }),
      outputSchema: z.object({
        orderNo: z.string(),
        orderDate: z.string(),
        customer: z.string(),
        items: z.array(z.object({ lineNo: z.number(), product: z.string(), quantity: z.number(), unitPrice: z.number(), lineTotal: z.number() })),
        total: z.number(),
      }),
      // Naya data likhta hai (readOnly nahi), lekin kuch mitata nahi (destructive nahi). Dobara chalane se
      // doosra order banta hai, is liye idempotent nahi.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, order_date, items }) => {
      const today = todayInPakistan();
      const orderDate = order_date ?? today;
      if (orderDate > today) return toolError(`The order date ${orderDate} is in the future (today is ${today}). Use today's date or an earlier one.`);
      if (orderDate < "2000-01-01") return toolError("The order date must be in 2000 or later.");
      const seen = new Set<string>();
      for (const it of items) {
        const k = it.product.toLowerCase();
        if (seen.has(k)) return toolError(`"${it.product}" appears twice. Put each product on one line and add up the quantity.`);
        seen.add(k);
      }
      try {
        const order = await forTenant(caller, (db) => createOrder(db, caller.orgId, { customer, orderDate, items }));
        const text =
          `✅ Created order ${order.orderNo} for ${order.customer} on ${order.orderDate} (amounts in PKR):\n` +
          order.items.map((i) => `- ${i.quantity} × ${i.product} @ ${i.unitPrice} = ${i.lineTotal}`).join("\n") +
          `\nTotal: ${order.total}`;
        return { content: [{ type: "text" as const, text }], structuredContent: order };
      } catch (err) {
        // Ghalat naam: model theek kar sakta hai. Baaqi database errors: aam, saaf message.
        if (err instanceof OrderInputError) return toolError(`${err.message} Nothing was saved. Check the names with get_sales_summary and try again.`);
        logDbError("create_order failed", err);
        return toolError("The order could not be saved, and nothing was changed. Try again in a moment.");
      }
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
  if (pathname === "/") return new Response("Noor's MCP server (step 06). Connect your MCP client to /mcp.", { headers: { "Content-Type": "text/plain" } });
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
