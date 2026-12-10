import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { created, dashboard, orderForm, ordersEmpty, ordersPage1, ordersPage2, sales } from "./fixtures";

// A tiny MCP Apps host for checking the widgets in an ordinary browser tab,
// with sample results instead of a server: `npm run preview:widgets`, then
// open dist/widgets/preview.html. It renders each widget the way Claude and
// ChatGPT do (a sandboxed iframe, the standard AppBridge), answers the
// widget's tool calls from the fixtures and logs every message.
//
//   ?widget=orders-table|sales-chart|order-form   which widget
//   &state=ready|empty|error|slow                 which state to show
//   &theme=light|dark

declare const WIDGET_HTML: Record<string, string>;

type Result = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
const ok = (data: object): Result => ({ content: [{ type: "text", text: "(sample result)" }], structuredContent: data as Record<string, unknown> });
const fail = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });

const params = new URLSearchParams(location.search);
const widget = params.get("widget") ?? "orders-table";
const state = params.get("state") ?? "ready";
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.dataset.theme = theme;

const log = document.getElementById("log")!;
function note(kind: string, detail: unknown) {
  const line = document.createElement("li");
  line.textContent = `${kind}: ${JSON.stringify(detail)}`;
  log.prepend(line);
}

/** What the model "called", and the server's answer, per widget. */
const SCENARIOS: Record<string, { tool: string; args: Record<string, unknown>; result: () => Result }> = {
  "orders-table": { tool: "list_orders", args: { limit: 3 }, result: () => ok(state === "empty" ? ordersEmpty : ordersPage1) },
  "sales-chart": { tool: "get_sales_summary", args: { group_by: "month" }, result: () => ok(sales("month")) },
  dashboard: { tool: "show_sales_dashboard", args: { blocks: ["kpis", "monthly_trend", "top_customers", "recent_orders"] }, result: () => ok(dashboard) },
  "order-form": { tool: "open_order_form", args: { customer: "karachi", items: [{ product: "oil", quantity: 2 }] }, result: () => ok(orderForm) },
};

/** The server side of the widget's own tool calls. */
function serverTool(name: string, args: Record<string, unknown>): Result {
  if (state === "error") return fail("The sales database could not be reached just now. Try again in a moment.");
  if (name === "list_orders") return ok(ordersPage2);
  if (name === "get_sales_summary") return ok(sales(args.group_by as "month" | "product" | "customer"));
  if (name === "create_order") {
    if (args.customer === "Lahore Mart") return fail('No product named "Saffron 1g" in your company.');
    return ok(created(String(args.customer), args.items as Array<{ product: string; quantity: number }>));
  }
  return fail(`Unknown tool ${name}`);
}

const scenario = SCENARIOS[widget]!;
const frame = document.createElement("iframe");
// The same sandbox hosts use: scripts, but no same-origin access to this page.
frame.sandbox.add("allow-scripts", "allow-forms");
frame.title = widget;
frame.srcdoc = WIDGET_HTML[widget]!;
document.getElementById("stage")!.append(frame);

frame.addEventListener("load", async () => {
  const bridge = new AppBridge(
    null,
    { name: "stockroom-preview-host", version: "1.0.0" },
    { serverTools: {}, openLinks: {}, message: { text: {} }, updateModelContext: { text: {} } },
    { hostContext: { theme, displayMode: "inline", platform: "web", locale: "en-GB" } },
  );
  bridge.onsizechange = ({ height }) => {
    if (height) frame.style.height = `${height}px`;
  };
  bridge.oncalltool = async (call) => {
    note("widget called", call);
    await new Promise((r) => setTimeout(r, 300));
    const result = serverTool(call.name, call.arguments ?? {});
    note("server answered", result.isError ? result.content[0]!.text : "ok");
    return result;
  };
  bridge.onmessage = async (message) => {
    note("widget sent a chat message", message);
    return {};
  };
  bridge.onupdatemodelcontext = async (context) => {
    note("widget updated the model's context", context);
    return {};
  };
  bridge.oninitialized = async () => {
    note("widget connected", scenario.tool);
    await bridge.sendToolInput({ arguments: scenario.args });
    if (state === "slow") return; // stays on "Loading…"
    if (state === "error" && widget !== "order-form") {
      await bridge.sendToolResult(fail("The sales database could not be reached just now. Try list_orders again in a moment."));
      return;
    }
    await bridge.sendToolResult(scenario.result());
  };
  await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
});
