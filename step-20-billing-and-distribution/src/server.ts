import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerGetCompanySettings, registerListMyCompanies, registerUpdateCompanySettings } from "./tools/company";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetOrder } from "./tools/get-order";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerShowSalesDashboard } from "./tools/show-dashboard";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerInviteMember, registerRemoveMember } from "./tools/members";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerAddPolicyDocument, registerSearchSalesPolicy } from "./tools/policy";
import { registerWidgets } from "./widgets/resources";
import { registerGetCompanyPlaybook, registerUpdateCompanyPlaybook } from "./tools/playbook";
import { registerSkills } from "./skills/source";
import { limitWriteTools } from "./state/write-limit";
import { registerDraftTools } from "./tools/draft";
import { registerImportTools } from "./tools/imports";
import { registerReportTools } from "./tools/reports";
import { registerReportTask } from "./tools/report-task";
import { registerReportTasks } from "./tasks/report-tasks";
import { registerEvents } from "./events/extension";
import { registerListRecentEvents } from "./tools/events";
import { confirmationCodec } from "./security/confirm";
import { guardTools } from "./security/guard";
import { meterTools } from "./billing/meter";
import { registerBillingTools } from "./tools/billing";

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
  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "0.1.0",
    },
    {
      // Step 16: every requestState a client echoes back (a confirmation's
      // sealed state) is verified BEFORE the tool runs: signature, expiry,
      // and the company and user it was issued to. A bad one never reaches a
      // tool; the SDK answers -32602 "Invalid or expired requestState".
      requestState: { verify: (state, ctx) => confirmationCodec().verify(state, ctx) },
    },
  );

  // Step 11: every write tool registered below checks the caller's rate
  // limit (their UserState Durable Object) before it runs.
  limitWriteTools(server);
  // Step 20: the plan check on every call (src/billing/meter.ts): paid
  // features, a cost confirmation for big calls, and the company's monthly
  // units. Installed between the two, so the guard (outermost) audits a plan
  // refusal, and a refused call never spends the user's write allowance.
  meterTools(server);
  // Step 16: every tool, read or write: the per-user call limit, the audit
  // log and the untrusted-data note (src/security/guard.ts). Installed after
  // limitWriteTools, so it runs first and also audits a write-limit refusal.
  guardTools(server);

  // Reading sales data.
  registerListOrders(server);
  registerGetOrder(server);
  registerGetSalesSummary(server);
  // Step 19: the intent-driven dashboard.
  registerShowSalesDashboard(server);
  registerAnswerBusinessQuestion(server);
  registerDescribeSchema(server);
  registerCompareDesigns(server);
  // Search by meaning (step 8): the company's own policies and products.
  registerSearchSalesPolicy(server);
  registerFindProducts(server);
  // Writing sales data. open_order_form only shows the form (step 9); the
  // order is created by create_order when the user presses Create order.
  registerOpenOrderForm(server);
  registerCreateOrder(server);
  // Step 11: a draft order built over several messages, kept in the user's
  // UserState Durable Object, submitted through create_order's own logic.
  registerDraftTools(server);
  // Step 12: bulk CSV imports, run in the background by the queue consumer.
  registerImportTools(server);
  // Step 13: year-end reports, built by a durable Workflow and published after an admin approves.
  registerReportTools(server);
  // Step 14: the same Workflow as an MCP task (Tasks extension), with
  // start_sales_report and get_report_status above as the fallback.
  registerReportTask(server);
  registerReportTasks(server);
  // Step 15: business events through the Events extension (poll and
  // webhook), with list_recent_events as the fallback for other clients.
  registerEvents(server);
  registerListRecentEvents(server);
  // The company: who belongs, and its own settings.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server);
  registerListCompanyMembers(server);
  registerInviteMember(server);
  registerRemoveMember(server);
  registerAddPolicyDocument(server);
  // Step 10: the playbook behind the company-playbook skill.
  registerGetCompanyPlaybook(server);
  registerUpdateCompanyPlaybook(server);
  // Step 20: the plan, usage and upgrades.
  registerBillingTools(server);

  // Step 9: the widgets (ui:// resources) that list_orders, get_sales_summary
  // and open_order_form point to. A host that renders MCP Apps shows them; any
  // other host shows the tools' text, so every tool still works without them.
  registerWidgets(server);

  // Step 10: Skills over MCP. The shared monthly-sales-review skill and the
  // caller's own company-playbook skill (src/skills/source.ts).
  registerSkills(server);

  return server;
}
