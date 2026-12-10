import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerGetCompanySettings, registerListMyCompanies, registerUpdateCompanySettings } from "./tools/company";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetOrder } from "./tools/get-order";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerInviteMember, registerRemoveMember } from "./tools/members";
import { registerAddPolicyDocument, registerSearchSalesPolicy } from "./tools/policy";

/**
 * Builds a fresh MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own registered tools. Nothing here may be cached
 * in module scope: a Worker isolate serves many requests at once, and anything
 * shared between them could leak one caller's data into another's reply.
 * Business data lives in Neon, reached through Hyperdrive; sign-in data in D1.
 *
 * Who is calling is not decided here: src/mcp-auth.ts verifies the token and
 * resolves the tenant context once (src/tenant.ts), and every handler reads
 * it with tenantFrom(ctx). Every sales tool reaches the database only through
 * forTenant() (src/db.ts), which routes the company to the shared or its own
 * database and sets it for row-level security. Every query also filters by
 * that company (org_id) itself. No tool takes a company or user ID as input.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-08",
    version: "0.1.0",
  });

  // Reading sales data.
  registerListOrders(server);
  registerGetOrder(server);
  registerGetSalesSummary(server);
  registerAnswerBusinessQuestion(server);
  registerDescribeSchema(server);
  registerCompareDesigns(server);
  // Search by meaning (step 8): the company's own policies and products.
  registerSearchSalesPolicy(server);
  registerFindProducts(server);
  // Writing sales data.
  registerCreateOrder(server);
  // The company: who belongs, and its own settings.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server);
  registerListCompanyMembers(server);
  registerInviteMember(server);
  registerRemoveMember(server);
  registerAddPolicyDocument(server);

  return server;
}
