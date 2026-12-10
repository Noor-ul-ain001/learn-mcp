import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect } from "./auth-flow";
import { callTool, currentUser, listResources, listTools, readResource } from "./mcp-client";
import { seedCompany } from "./sales-db";
import { asUser, setUpCompanies, type Company } from "./tenancy/companies";

// Step 9: the MCP Apps widgets. What the host sees (tools/list, resources/list,
// resources/read) is checked here, plus the two promises behind every widget:
// a text answer behind every screen, and only the caller's own company's data,
// whether the model calls the tool or the widget calls it back.

const MCP_APP_MIME = "text/html;profile=mcp-app";
const LINKED = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  // Step 14: the report task's progress card.
  generate_sales_report: "ui://stockroom/task-status.html",
  // Step 19: the intent-driven dashboard.
  show_sales_dashboard: "ui://stockroom/dashboard.html",
  // Step 20: the plan and usage card.
  get_my_plan: "ui://stockroom/my-plan.html",
} as const;

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("tools point at their widgets", () => {
  it("links list_orders, get_sales_summary and open_order_form to a ui:// resource, in the current and the older key", async () => {
    const tools = await listTools();
    for (const [name, uri] of Object.entries(LINKED)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta, name).toMatchObject({ ui: { resourceUri: uri }, "ui/resourceUri": uri });
      // The description tells the model which screen it shows.
      expect(tool?.description, name).toMatch(/table|chart|form|progress card|dashboard/);
    }
    // Every other tool stays plain: no widget the model didn't choose.
    for (const tool of tools.filter((t) => !(t.name in LINKED))) expect(tool._meta?.ui, tool.name).toBeUndefined();
  });

  it("lists each widget as a resource with the MCP Apps type", async () => {
    const resources = await listResources();
    for (const uri of Object.values(LINKED)) {
      expect(resources.find((r) => r.uri === uri), uri).toMatchObject({ uri, mimeType: MCP_APP_MIME });
    }
  });
});

describe("the widget HTML", () => {
  it("is one self-contained page: inline script and style, nothing from another origin, an empty CSP", async () => {
    for (const uri of Object.values(LINKED)) {
      const reply = await readResource(uri);
      expect(reply.error, uri).toBeUndefined();
      const [content] = reply.result!.contents;
      expect(content!.mimeType).toBe(MCP_APP_MIME);
      const html = content!.text;
      expect(html).toMatch(/^<!doctype html>/);
      expect(html).toContain('<div id="root"></div>');
      expect(html).toContain('<script type="module">');
      // No external script, stylesheet or font: the sandbox would block it.
      expect(html).not.toMatch(/<script[^>]+src=/);
      expect(html).not.toMatch(/<link[^>]+href=/);
      expect(content!._meta).toEqual({ ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } });
      // The payload budget in widgets/build.ts.
      expect(html.length).toBeLessThan(750_000);
    }
  });

  it("holds no company data: it is the same page for every caller", async () => {
    const eve = await signUpAndConnect("Eve");
    const mine = (await readResource(LINKED.list_orders)).result!.contents[0]!.text;
    const theirs = (await readResource(LINKED.list_orders, asUser(eve))).result!.contents[0]!.text;
    expect(theirs).toBe(mine);
    expect(mine).not.toContain("Karachi Foods");
  });
});

describe("a text answer behind every screen", () => {
  it("every widget tool returns a readable text summary as well as the structured data the widget draws", async () => {
    for (const [name, args] of [
      ["list_orders", { limit: 5 }],
      ["get_sales_summary", { group_by: "month" }],
      ["open_order_form", {}],
    ] as const) {
      const result = await callTool<Record<string, unknown>>(name, args);
      expect(result.isError, name).toBeFalsy();
      expect(result.structuredContent, name).toBeDefined();
      expect(result.content[0]!.text.length, name).toBeGreaterThan(40);
    }
    const form = await callTool("open_order_form", {});
    // Without a widget, the model still knows what to do next.
    expect(form.content[0]!.text).toContain("call create_order");
  });
});

describe("open_order_form", () => {
  it("pre-fills only names that exist in the caller's company, reports the rest as not found, and saves nothing", async () => {
    const orderCount = async () =>
      (await callTool<{ tables: Array<{ name: string; rowsInYourCompany: number }> }>("describe_schema", {})).structuredContent!.tables.find(
        (t) => t.name === "orders",
      )!.rowsInYourCompany;
    const before = await orderCount();
    const result = await callTool<{ draft: unknown; unmatched: string[]; currency: string; products: Array<{ name: string; list_price: number }> }>(
      "open_order_form",
      { customer: "KARACHI", items: [{ product: "cooking oil", quantity: 3 }, { product: "Unicorn Milk" }, { product: "Cooking Oil 1L" }] },
    );
    expect(result.structuredContent!.draft).toEqual({ customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 3 }] });
    expect(result.structuredContent!.unmatched).toEqual(["Unicorn Milk"]);
    expect(result.structuredContent!.currency).toBe("PKR");
    expect(result.structuredContent!.products.find((p) => p.name === "Cooking Oil 1L")?.list_price).toBe(560);
    expect(await orderCount()).toBe(before);
  });

  it("refuses an extra field such as a price: the form can't set prices", async () => {
    const result = await callTool("open_order_form", { items: [{ product: "Cooking Oil 1L", quantity: 1, unit_price: 1 }] });
    expect(result.isError).toBe(true);
  });
});

describe("tenant isolation through the widgets", () => {
  let companies: { alice: Company; carol: Company; bob: Company };
  beforeAll(async () => {
    companies = await setUpCompanies();
  });

  it("fills each company's order form with its own customers only (shared and dedicated tiers)", async () => {
    const all = [companies.alice, companies.carol, companies.bob];
    for (const me of all) {
      const form = await callTool<{ customers: Array<{ name: string }> }>("open_order_form", {}, asUser(me.user));
      const text = JSON.stringify(form);
      expect(form.structuredContent!.customers.map((c) => c.name)).toContain(`${me.marker} Traders`);
      for (const other of all.filter((o) => o !== me)) expect(text, `${me.marker} saw ${other.marker}`).not.toContain(other.marker);
    }
  });

  it("does not match another company's customer, even when the model names it exactly", async () => {
    const { alice, bob } = companies;
    const form = await callTool<{ draft: { customer: string | null }; customers: Array<{ name: string }> }>(
      "open_order_form",
      { customer: `${bob.marker} Traders` },
      asUser(alice.user),
    );
    expect(form.structuredContent!.draft.customer).toBeNull();
    expect(form.structuredContent!.customers.map((c) => c.name)).not.toContain(`${bob.marker} Traders`);
  });

  it("re-checks the company on the calls a widget makes back: paging, regrouping and creating an order", async () => {
    const { alice, bob } = companies;
    // The OrdersTable's "Load more": the cursor is only a position, never a company.
    const firstPage = await callTool<{ nextCursor: string }>("list_orders", { limit: 5 }, asUser(alice.user));
    const bobNext = await callTool<{ orders: Array<{ customer: string }> }>("list_orders", { limit: 50, cursor: firstPage.structuredContent!.nextCursor }, asUser(bob.user));
    expect(JSON.stringify(bobNext)).not.toContain(alice.marker);

    // The SalesChart's tabs.
    const byCustomer = await callTool("get_sales_summary", { group_by: "customer", limit: 36 }, asUser(bob.user));
    expect(JSON.stringify(byCustomer)).toContain(bob.marker);
    expect(JSON.stringify(byCustomer)).not.toContain(alice.marker);

    // The OrderForm's Create order, for a customer only Alice has.
    const stolen = await callTool("create_order", { customer: `${alice.marker} Traders`, items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, asUser(bob.user));
    expect(stolen.isError).toBe(true);
    expect(stolen.content[0]!.text).toContain("No customer named");
  });
});
