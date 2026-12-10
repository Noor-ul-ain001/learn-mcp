import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_URIS } from "./contracts";
// Built by `npm run build:widgets` (widgets/build.ts): one self-contained
// HTML file per widget, React and the ext-apps runtime inlined, no external
// script, style or font. Wrangler imports .html files as text.
import orderFormHtml from "../../dist/widgets/order-form.html";
import ordersTableHtml from "../../dist/widgets/orders-table.html";
import salesChartHtml from "../../dist/widgets/sales-chart.html";
import taskStatusHtml from "../../dist/widgets/task-status.html";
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
    uri: WIDGET_URIS.ordersTable,
    name: "Orders table",
    description: "A sortable, pageable table of the company's orders, shown with list_orders results.",
    html: ordersTableHtml,
  },
  {
    uri: WIDGET_URIS.salesChart,
    name: "Sales chart",
    description: "A chart of revenue by month, product or customer, shown with get_sales_summary results.",
    html: salesChartHtml,
  },
  {
    uri: WIDGET_URIS.orderForm,
    name: "Order form",
    description: "An order-entry form that creates the order with create_order when the user presses Create order.",
    html: orderFormHtml,
  },
  {
    uri: WIDGET_URIS.taskStatus,
    name: "Report task status",
    description: "The progress of a sales report started with generate_sales_report, then the finished report.",
    html: taskStatusHtml,
  },
  {
    uri: WIDGET_URIS.dashboard,
    name: "Sales dashboard",
    description: "An at-a-glance dashboard of the blocks show_sales_dashboard chose: KPI cards, a monthly trend, top products or customers, recent orders.",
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
