import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect } from "./auth-flow";
import { callTool, currentUser, listResources, listTools, readResource } from "./mcp-client";
import { seedCompany } from "./inventory-db";
import { asUser, setUpCompanies, type Company } from "./tenancy/companies";

// The MCP Apps widgets. What the host sees (tools/list, resources/list,
// resources/read) is checked here, plus the two promises behind every widget:
// a text answer behind every screen, and only the caller's own company's data,
// whether the model calls the tool or the widget calls it back.

const MCP_APP_MIME = "text/html;profile=mcp-app";
const LINKED = {
  list_products: "ui://inventory/stock-table.html",
  open_reorder_form: "ui://inventory/reorder-form.html",
  create_purchase_order: "ui://inventory/po-card.html",
  get_purchase_order: "ui://inventory/po-card.html",
  receive_delivery: "ui://inventory/po-card.html",
  submit_po_draft: "ui://inventory/po-card.html",
  show_inventory_dashboard: "ui://inventory/dashboard.html",
  get_my_plan: "ui://inventory/my-plan.html",
} as const;
const URIS = [...new Set(Object.values(LINKED))];

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("tools point at their widgets", () => {
  it("links each screen's tools to a ui:// resource, in the current and the older key", async () => {
    const tools = await listTools();
    for (const [name, uri] of Object.entries(LINKED)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta, name).toMatchObject({ ui: { resourceUri: uri }, "ui/resourceUri": uri });
      // The description tells the model which screen it shows.
      expect(tool?.description, name).toMatch(/table|card|form|dashboard|meter/);
    }
    // Every other tool stays plain: no widget the model didn't choose.
    for (const tool of tools.filter((t) => !(t.name in LINKED))) expect(tool._meta?.ui, tool.name).toBeUndefined();
  });

  it("lists each widget as a resource with the MCP Apps type", async () => {
    const resources = await listResources();
    expect(resources.map((r) => r.uri).sort()).toEqual([...URIS].sort());
    for (const uri of URIS) expect(resources.find((r) => r.uri === uri), uri).toMatchObject({ uri, mimeType: MCP_APP_MIME });
  });
});

describe("the widget HTML", () => {
  it("is one self-contained page: inline script and style, nothing from another origin, an empty CSP", async () => {
    for (const uri of URIS) {
      const reply = await readResource(uri);
      expect(reply.error, uri).toBeUndefined();
      const [content] = reply.result!.contents;
      expect(content!.mimeType).toBe(MCP_APP_MIME);
      const html = content!.text;
      expect(html).toMatch(/^<!doctype html>/);
      expect(html).toContain('<div id="root"></div>');
      expect(html).toContain('<script type="module">');
      expect(html).not.toMatch(/<script[^>]+src=/);
      expect(html).not.toMatch(/<link[^>]+href=/);
      expect(content!._meta).toEqual({ ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } });
      // The payload budget in widgets/build.ts.
      expect(html.length).toBeLessThan(750_000);
    }
  });

  it("holds no company data: it is the same page for every caller", async () => {
    const eve = await signUpAndConnect("Eve");
    const mine = (await readResource(LINKED.list_products)).result!.contents[0]!.text;
    const theirs = (await readResource(LINKED.list_products, asUser(eve))).result!.contents[0]!.text;
    expect(theirs).toBe(mine);
    expect(mine).not.toContain("Punjab Oil Mills");
  });
});

describe("a text answer behind every screen", () => {
  it("every widget tool returns a readable text summary as well as the structured data the widget draws", async () => {
    for (const [name, args] of [
      ["list_products", { limit: 5 }],
      ["open_reorder_form", {}],
      ["get_purchase_order", { po_number: "PO-0002" }],
      ["show_inventory_dashboard", {}],
      ["get_my_plan", {}],
    ] as const) {
      const result = await callTool<Record<string, unknown>>(name, args);
      expect(result.isError, name).toBeFalsy();
      expect(result.structuredContent, name).toBeDefined();
      expect(result.content[0]!.text.length, name).toBeGreaterThan(40);
    }
    const form = await callTool("open_reorder_form", {});
    // Without a widget, the model still knows what to do next.
    expect(form.content[0]!.text).toContain("call create_purchase_order");
  });
});

describe("open_reorder_form", () => {
  it("suggests enough to get back above the reorder point, groups by supplier, and saves nothing", async () => {
    const count = async () => (await callTool<{ purchase_orders: unknown[] }>("list_purchase_orders", { status: "all", limit: 100 })).structuredContent!.purchase_orders.length;
    const before = await count();
    const result = await callTool<{ currency: string; selected_supplier: string | null; suppliers: Array<{ name: string; lines: Array<{ sku: string; on_hand: number; on_order: number; reorder_point: number; suggested_qty: number }> }> }>(
      "open_reorder_form",
      { supplier: "karachi" },
    );
    const form = result.structuredContent!;
    expect(form.currency).toBe("PKR");
    expect(form.selected_supplier).toBe("Karachi FMCG Wholesale");
    for (const s of form.suppliers)
      for (const l of s.lines) {
        expect(l.on_hand + l.on_order, `${l.sku} needs reordering`).toBeLessThanOrEqual(l.reorder_point);
        expect(l.on_hand + l.on_order + l.suggested_qty, `${l.sku} gets back above its point`).toBeGreaterThan(l.reorder_point);
      }
    expect(await count()).toBe(before);
  });

  it("refuses a price on a purchase order line: the form can't set prices", async () => {
    const result = await callTool("create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 1, unit_cost: 1 }] });
    expect(result.isError).toBe(true);
  });

  it("raises one order for a double press of the form's button (the same request id)", async () => {
    const request_id = crypto.randomUUID();
    const args = { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-5L", quantity: 10 }], request_id };
    const first = await callTool<{ po_number: string }>("create_purchase_order", args);
    const second = await callTool<{ po_number: string }>("create_purchase_order", args);
    expect(second.structuredContent!.po_number).toBe(first.structuredContent!.po_number);
    expect(second.content[0]!.text).toContain("already raised");
  });
});

describe("tenant isolation through the widgets", () => {
  let companies: { alice: Company; carol: Company; bob: Company };
  beforeAll(async () => {
    companies = await setUpCompanies();
  });

  it("fills each company's stock table and reorder form with its own products only", async () => {
    const all = [companies.alice, companies.carol, companies.bob];
    for (const me of all) {
      const table = await callTool<{ products: Array<{ name: string }> }>("list_products", { status: "low", limit: 100 }, asUser(me.user));
      const form = await callTool("open_reorder_form", {}, asUser(me.user));
      expect(table.structuredContent!.products.map((p) => p.name)).toContain(`${me.marker} Widget`);
      expect(JSON.stringify(form)).toContain(`${me.marker} Supplies`);
      for (const other of all.filter((o) => o !== me)) {
        expect(JSON.stringify(table), `${me.marker} saw ${other.marker}`).not.toContain(other.marker);
        expect(JSON.stringify(form), `${me.marker} saw ${other.marker}`).not.toContain(other.marker);
      }
    }
  });

  it("re-checks the company on the calls a widget makes back: paging, filtering, raising and receiving", async () => {
    const { alice, bob } = companies;
    // The stock table's Next: the cursor is only a position, never a company.
    const firstPage = await callTool<{ nextCursor: string }>("list_products", { limit: 5 }, asUser(alice.user));
    const bobNext = await callTool("list_products", { limit: 50, cursor: firstPage.structuredContent!.nextCursor }, asUser(bob.user));
    expect(JSON.stringify(bobNext)).not.toContain(alice.marker);

    // The reorder form's Raise purchase order, for a supplier and product only Alice has.
    const stolen = await callTool("create_purchase_order", { supplier: `${alice.marker} Supplies`, lines: [{ product: alice.privateSku, quantity: 1 }] }, asUser(bob.user));
    expect(stolen.isError).toBe(true);
    expect(stolen.content[0]!.text).toContain("No supplier");

    // The PO card's Received in full, on Alice's order number, as Bob.
    const raised = await callTool<{ po_number: string }>("create_purchase_order", { supplier: `${alice.marker} Supplies`, lines: [{ product: alice.privateSku, quantity: 3 }] }, asUser(alice.user));
    const received = await callTool("receive_delivery", { po_number: raised.structuredContent!.po_number }, asUser(bob.user));
    expect(JSON.stringify(received)).not.toContain(alice.marker);
  });
});
