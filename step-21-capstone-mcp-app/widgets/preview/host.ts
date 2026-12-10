import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { dashboard, myPlan, poCard, reorderForm, stockEmpty, stockLow, stockPage1, stockPage2 } from "./fixtures";

// A tiny MCP Apps host for checking the widgets in an ordinary browser tab,
// with sample results instead of a server: `npm run preview:widgets`, then
// open dist/widgets/preview.html. It renders each widget the way Claude and
// ChatGPT do (a sandboxed iframe, the standard AppBridge), answers the
// widget's tool calls from the fixtures and logs every message.
//
//   ?widget=stock-table|reorder-form|po-card|dashboard|my-plan   which widget
//   &status=pending_approval|sent|received|rejected   (po-card only)
//   &state=ready|empty|error|slow                 which state to show
//   &theme=light|dark

declare const WIDGET_HTML: Record<string, string>;

type Result = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
const ok = (data: object): Result => ({ content: [{ type: "text", text: "(sample result)" }], structuredContent: data as Record<string, unknown> });
const fail = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });

const params = new URLSearchParams(location.search);
const widget = params.get("widget") ?? "stock-table";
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
const poStatus = (params.get("status") ?? "pending_approval") as Parameters<typeof poCard>[0];
const SCENARIOS: Record<string, { tool: string; args: Record<string, unknown>; result: () => Result }> = {
  "stock-table": { tool: "list_products", args: {}, result: () => ok(state === "empty" ? stockEmpty : stockPage1) },
  "reorder-form": { tool: "open_reorder_form", args: {}, result: () => ok(state === "empty" ? { ...reorderForm, suppliers: [], selected_supplier: null } : reorderForm) },
  "po-card": { tool: "get_purchase_order", args: { po_number: "PO-0003" }, result: () => ok(poCard(poStatus)) },
  dashboard: { tool: "show_inventory_dashboard", args: {}, result: () => ok(dashboard) },
  "my-plan": { tool: "get_my_plan", args: {}, result: () => ok(myPlan) },
};

/** The server side of the widget's own tool calls. */
function serverTool(name: string, args: Record<string, unknown>): Result {
  if (state === "error") return fail("The inventory database could not be reached just now. Nothing was changed. Try again in a moment.");
  if (name === "list_products") return ok(args.cursor ? stockPage2 : args.status === "all" ? stockPage1 : stockLow);
  if (name === "create_purchase_order") {
    if (args.supplier === "Punjab Oil Mills") return fail("Purchasing is on the Pro and Team plans. A manager can upgrade with upgrade_plan.");
    return ok(poCard("pending_approval", String(args.supplier)));
  }
  if (name === "receive_delivery") return ok(poCard("received"));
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
    if (state === "error" && widget !== "reorder-form") {
      await bridge.sendToolResult(fail("The inventory database could not be reached just now. Try again in a moment."));
      return;
    }
    await bridge.sendToolResult(scenario.result());
  };
  await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
});
