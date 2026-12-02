// Step 9: MCP Apps widgets. Har widget ek ui:// resource hai (bundled HTML, npm run build:widgets se),
// aur tool apne _meta.ui.resourceUri se batata hai ke us ke result ke saath kaunsa widget dikhana hai.
// Sirf standard @modelcontextprotocol/ext-apps APIs: Claude aur ChatGPT dono yahi samajhte hain.
// Jo client widgets nahi dikhata, woh _meta.ui ko nazar-andaz karke tool ka text dikhata hai.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import orderFormHtml from "../dist/widgets/order-form/index.html";
import ordersTableHtml from "../dist/widgets/orders-table/index.html";
import salesChartHtml from "../dist/widgets/sales-chart/index.html";
import taskStatusHtml from "../dist/widgets/task-status/index.html";
import salesDashboardHtml from "../dist/widgets/sales-dashboard/index.html";
import planUsageHtml from "../dist/widgets/plan-usage/index.html";

// Version URI mein: widget badle to naya URI, taake host purana cached HTML na dikhaye.
export const WIDGETS = {
  ordersTable: { uri: "ui://stockroom/orders-table-v2.html", name: "Orders table", html: ordersTableHtml },
  salesChart: { uri: "ui://stockroom/sales-chart-v2.html", name: "Sales chart", html: salesChartHtml },
  orderForm: { uri: "ui://stockroom/order-form-v2.html", name: "Order form", html: orderFormHtml },
  // Step 14: report task ki progress, phir report.
  taskStatus: { uri: "ui://stockroom/task-status-v2.html", name: "Task status", html: taskStatusHtml },
  // Step 19: intent-driven "command deck" dashboard (hero trend, KPI ticker, treemap, podiums, risk lane, gauge).
  salesDashboard: { uri: "ui://stockroom/sales-dashboard-v3.html", name: "Sales dashboard", html: salesDashboardHtml },
  // Step 20: plan, usage aur plans ka muqabla (get_my_plan). Upgrade sirf Stripe ka link kholta hai, checkout andar nahi.
  planUsage: { uri: "ui://stockroom/plan-usage-v1.html", name: "Plan and usage", html: planUsageHtml },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const w of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      w.name,
      w.uri,
      {
        description: `Stockroom ${w.name.toLowerCase()} widget (MCP App).`,
        // CSP: widget koi bahar ka domain nahi chhoota (sab data callServerTool se aata hai), is liye
        // connectDomains/resourceDomains khaali: host default "sab block" rakhta hai.
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
      },
      async () => ({
        // HTML mein koi company data nahi (sirf code), data tool result se aata hai. Is liye yeh har company ke liye ek jaisa hai.
        contents: [{ uri: w.uri, mimeType: RESOURCE_MIME_TYPE, text: w.html }],
      }),
    );
  }
}
