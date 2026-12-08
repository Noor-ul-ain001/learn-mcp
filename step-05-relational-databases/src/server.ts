import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

/**
 * Builds a fresh MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own registered tools. Nothing here may be cached
 * in module scope: a Worker isolate serves many requests at once, and anything
 * shared between them could leak one caller's data into another's reply.
 * Business data lives in Neon (src/db.ts opens one read-only connection per
 * tool call), and sign-in data in D1.
 *
 * Who is calling is not decided here: src/mcp-auth.ts verifies the token and
 * each handler reads the caller with callerFrom(ctx). Every sales query is
 * filtered by that caller's company (org_id), never by tool input.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListCompanyMembers(server);

  return server;
}
