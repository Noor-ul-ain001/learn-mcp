import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_URIS } from "./contracts";
// Built by `npm run build:widgets` (widgets/build.ts): one self-contained
// HTML file per widget, React and the ext-apps runtime inlined, no external
// script, style or font. Wrangler imports .html files as text.
import stockTableHtml from "../../dist/widgets/stock-table.html";
import reorderFormHtml from "../../dist/widgets/reorder-form.html";
import poCardHtml from "../../dist/widgets/po-card.html";
import dashboardHtml from "../../dist/widgets/dashboard.html";
import myPlanHtml from "../../dist/widgets/my-plan.html";

// The fixed screens this server can show (book lesson 20.10: the model
// picks one screen per request and fills it with data; it never writes HTML).
//
// The HTML is the same for every company: it holds no data. Data reaches a
// widget only as the tool result the host passes in, or through a tool the
// widget calls back, and every one of those calls is checked against the
// caller's token and company like any other.
//
// The CSP is empty on purpose: the widgets reach no outside domain, so the
// host's default (block everything) is what we want (book lesson 20.6).
const WIDGETS = [
  {
    uri: WIDGET_URIS.stockTable,
    name: "Stock table",
    description: "A filterable table of the company's products and stock levels, low and out-of-stock first, shown with list_products results.",
    html: stockTableHtml,
  },
  {
    uri: WIDGET_URIS.reorderForm,
    name: "Reorder form",
    description: "A reorder form of the products to restock, by supplier, that raises the purchase order with create_purchase_order when the user presses Raise purchase order.",
    html: reorderFormHtml,
  },
  {
    uri: WIDGET_URIS.poCard,
    name: "Purchase-order card",
    description: "One purchase order: supplier, lines, total, its approval and delivery progress, and what happens next.",
    html: poCardHtml,
  },
  {
    uri: WIDGET_URIS.dashboard,
    name: "Inventory dashboard",
    description: "KPI cards for stock value, low and out-of-stock products and open purchase orders, the most urgent reorders and 14 days of stock movement.",
    html: dashboardHtml,
  },
  {
    uri: WIDGET_URIS.myPlan,
    name: "My plan",
    description: "The company's plan, this month's usage and the reset date, shown with get_my_plan. No checkout inside it.",
    html: myPlanHtml,
  },
] as const;

export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
          },
        ],
      }),
    );
  }
}
