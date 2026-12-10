import { McpServer } from "@modelcontextprotocol/server";
import { registerGetCompanySettings, registerListMyCompanies, registerUpdateCompanySettings } from "./tools/company";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerInviteMember, registerRemoveMember } from "./tools/members";
import { registerGetProduct, registerListProducts, registerRecordStockMovement, registerShowInventoryDashboard } from "./tools/stock";
import { registerAddProduct, registerAddSupplier, registerListSuppliers, registerSetReorderRule } from "./tools/catalog";
import {
  registerCancelPurchaseOrder,
  registerCreatePurchaseOrder,
  registerDecidePurchaseOrder,
  registerGetPurchaseOrder,
  registerListPurchaseOrders,
  registerOpenReorderForm,
  registerReceiveDelivery,
} from "./tools/purchase-orders";
import { registerPoDraftTools } from "./tools/po-draft";
import { registerWidgets } from "./widgets/resources";
import { limitWriteTools } from "./state/write-limit";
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
 * it with tenantFrom(ctx). Every inventory tool reaches the database only through
 * forTenant() (src/db.ts), which routes the company to the shared or its own
 * database and sets it for row-level security. Every query also filters by
 * that company (org_id) itself. No tool takes a company or user ID as input.
 *
 * Stockroom Inventory: the capstone (step 21). The core is stock, suppliers
 * and purchase orders with four screens; the extras are the approval Workflow,
 * the purchase-order draft (a Durable Object) and self-serve billing. NOTES.md
 * says why each extra is there and why the others are not.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-21",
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

  // Stock: what is on the shelf, and the at-a-glance dashboard.
  registerListProducts(server);
  registerGetProduct(server);
  registerShowInventoryDashboard(server);
  registerRecordStockMovement(server);
  // The catalogue: suppliers and products (changes are for managers).
  registerListSuppliers(server);
  registerAddSupplier(server);
  registerAddProduct(server);
  registerSetReorderRule(server);
  // Purchasing: the reorder form, purchase orders and their approval Workflow.
  registerOpenReorderForm(server);
  registerCreatePurchaseOrder(server);
  registerListPurchaseOrders(server);
  registerGetPurchaseOrder(server);
  registerDecidePurchaseOrder(server);
  registerReceiveDelivery(server);
  registerCancelPurchaseOrder(server);
  // A purchase order built over several messages, in the user's Durable Object.
  registerPoDraftTools(server);
  // The company: who belongs, and its own settings.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server);
  registerListCompanyMembers(server);
  registerInviteMember(server);
  registerRemoveMember(server);
  // Self-serve billing: the plan, usage and upgrades.
  registerBillingTools(server);

  // The screens (ui:// resources). A host that renders MCP Apps shows them;
  // any other host shows the tools' text, so every tool works without them.
  registerWidgets(server);

  return server;
}
