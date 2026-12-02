// Step 9: MCP Apps widgets. Tools point at ui:// resources, the resources serve self-contained HTML with the
// MCP Apps MIME type, the widget HTML holds no company data, and the tools a widget calls stay scoped to the caller.
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../src/widgets";
import { deleteCompanyData, mcp, orgOf, seedOneSale, signUpAndConnect, tool } from "./helpers";

let a: { token: string; org: string };
let b: { token: string; org: string };

beforeAll(async () => {
  const ua = await signUpAndConnect("WidgetA");
  const ub = await signUpAndConnect("WidgetB");
  a = { token: ua.token, org: await orgOf(ua.userId) };
  b = { token: ub.token, org: await orgOf(ub.userId) };
  await seedOneSale(a.org, "shared", "Widget A Customer");
  await seedOneSale(b.org, "shared", "Widget B Customer");
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(a.org);
  await deleteCompanyData(b.org);
}, 60_000);

describe("step 09 (carried into step 10): widgets", () => {
  it("links list_orders, get_sales_summary and open_order_form to their widgets", async () => {
    const { body } = await mcp(a.token, "tools/list");
    const tools = body.result.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    const uriOf = (n: string) => tools.find((t) => t.name === n)?._meta?.ui?.resourceUri;
    expect(uriOf("list_orders")).toBe(WIDGETS.ordersTable.uri);
    expect(uriOf("get_sales_summary")).toBe(WIDGETS.salesChart.uri);
    expect(uriOf("open_order_form")).toBe(WIDGETS.orderForm.uri);
    // Tools without a screen stay plain.
    expect(uriOf("create_order")).toBeUndefined();
  });

  it("lists the three widget resources and serves each as a self-contained MCP App", async () => {
    const list = await mcp(a.token, "resources/list");
    const uris = (list.body.result.resources as { uri: string }[]).map((r) => r.uri).sort();
    expect(uris).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const w of Object.values(WIDGETS)) {
      const { body } = await mcp(a.token, "resources/read", { uri: w.uri }, w.uri);
      const [content] = body.result.contents as { uri: string; mimeType: string; text: string }[];
      expect(content.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(content.text).toMatch(/^<!doctype html>/i);
      // Everything inlined: no script or stylesheet fetched from elsewhere (the sandbox CSP would block it).
      expect(content.text).not.toMatch(/<script[^>]+src=/i);
      expect(content.text).not.toMatch(/<link[^>]+stylesheet/i);
      expect(content.text.length).toBeLessThan(600_000);
    }
  });

  it("widget HTML is the same for every company (data comes only from the tool result)", async () => {
    const uri = WIDGETS.ordersTable.uri;
    const ra = (await mcp(a.token, "resources/read", { uri }, uri)).body.result.contents[0].text as string;
    const rb = (await mcp(b.token, "resources/read", { uri }, uri)).body.result.contents[0].text as string;
    expect(ra).toBe(rb);
    expect(ra).not.toContain("Widget A Customer");
  });

  it("open_order_form lists only my company's customers and products", async () => {
    const res = await tool(a.token, "open_order_form", { org_id: b.org });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.customers).toEqual(["Widget A Customer"]);
    expect(res.structuredContent.products).toEqual([{ name: "Test Product", listPrice: 500 }]);
    expect(res.structuredContent.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(JSON.stringify(res)).not.toContain("Widget B Customer");
  });

  it("the form's create_order call is checked against the caller's company", async () => {
    // What the OrderForm sends through the host: another company's customer is refused, my own works.
    const theirs = await tool(a.token, "create_order", { customer: "Widget B Customer", items: [{ product: "Test Product", quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    const mine = await tool(a.token, "create_order", { customer: "Widget A Customer", items: [{ product: "Test Product", quantity: 3 }] });
    expect(mine.isError).toBeFalsy();
    expect(mine.structuredContent).toMatchObject({ customer: "Widget A Customer", total: 1500 });
  });

  it("every widget tool still returns a text summary for clients that show no widgets", async () => {
    for (const [name, args] of [
      ["list_orders", {}],
      ["get_sales_summary", { group_by: "month" }],
      ["open_order_form", {}],
    ] as const) {
      const res = await tool(a.token, name, args);
      expect(res.content[0].text.length, name).toBeGreaterThan(10);
    }
  });
});
