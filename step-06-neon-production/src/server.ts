import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

/**
 * Builds a fresh MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own registered tools. Nothing here may be cached
 * in module scope: a Worker isolate serves many requests at once, and anything
 * shared between them could leak one caller's data into another's reply.
 * Business data lives in Neon, reached through Hyperdrive; sign-in data in D1.
 *
 * Who is calling is not decided here: src/mcp-auth.ts verifies the token, and
 * every sales tool reaches Neon only through forTenant() (src/db.ts), which
 * sets the caller's company for row-level security. Every sales query also
 * filters by that company (org_id) itself, never by tool input.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  // Reading sales data.
  registerListOrders(server);
  registerGetSalesSummary(server);
  registerAnswerBusinessQuestion(server);
  registerDescribeSchema(server);
  registerCompareDesigns(server);
  // Writing sales data.
  registerCreateOrder(server);
  // The company (sign-in data in D1).
  registerListCompanyMembers(server);

  return server;
}
