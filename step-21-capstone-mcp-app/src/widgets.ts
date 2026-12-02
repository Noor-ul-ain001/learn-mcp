// MCP Apps widgets. Har widget ek ui:// resource (bundled HTML, npm run build:widgets), aur tool apne
// _meta.ui.resourceUri se batata hai ke us ke result ke saath kaunsa dikhana hai. Model user ki baat se tool chunta hai,
// is liye screen bhi intent se chuni jati hai. Sirf standard @modelcontextprotocol/ext-apps: Claude aur ChatGPT dono.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import approvalCardHtml from "../dist/widgets/approval-card/index.html";
import dispatchBoardHtml from "../dist/widgets/dispatch-board/index.html";
import shipmentTimelineHtml from "../dist/widgets/shipment-timeline/index.html";
import stockTableHtml from "../dist/widgets/stock-table/index.html";
import supplyDashboardHtml from "../dist/widgets/supply-dashboard/index.html";

// Version URI mein: widget badle to naya URI, taake host purana cached HTML na dikhaye.
export const WIDGETS = {
  stockTable: { uri: "ui://supplyloop/stock-table-v1.html", name: "Stock table", html: stockTableHtml },
  approvalCard: { uri: "ui://supplyloop/approval-card-v1.html", name: "Purchase request card", html: approvalCardHtml },
  shipmentTimeline: { uri: "ui://supplyloop/shipment-timeline-v1.html", name: "Shipment timeline", html: shipmentTimelineHtml },
  dispatchBoard: { uri: "ui://supplyloop/dispatch-board-v1.html", name: "Dispatch board", html: dispatchBoardHtml },
  supplyDashboard: { uri: "ui://supplyloop/supply-dashboard-v1.html", name: "Supply dashboard", html: supplyDashboardHtml },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const w of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      w.name,
      w.uri,
      {
        description: `SupplyLoop ${w.name.toLowerCase()} widget (MCP App).`,
        // Widget koi bahar ka domain nahi chhoota (data callServerTool se), is liye CSP mein kuch allow nahi.
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
      },
      // HTML mein company data nahi (sirf code); data tool result se. Is liye har company ke liye ek jaisa.
      async () => ({ contents: [{ uri: w.uri, mimeType: RESOURCE_MIME_TYPE, text: w.html }] }),
    );
  }
}
