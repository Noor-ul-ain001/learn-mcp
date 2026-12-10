import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { settingsKey } from "../../src/settings";
import { chooseCompany, connectAs } from "../auth-flow";
import { callTool, type ToolResult } from "../mcp-client";
import { asConnector, asSuperuser } from "../pg";
import { expectCreatePurchaseOrderScoped, expectEveryReadToolScoped } from "../tool-matrix";
import { asUser, makeDedicated, setUpCompanies, type Company } from "./companies";

// The cross-tenant suite (book lessons 18.13 and 19.12). Act as one company
// and try every way across the line into another: through every tool, by
// guessing SKUs, PO numbers and resource URIs, through KV, with a query that
// has no WHERE clause, by picking a company you don't belong to, and by
// naming one in a tool argument. Every attempt must fail.
//
// All three companies share one database, kept apart by row-level security.
// The last test points a company at a dedicated database binding that
// doesn't exist, and checks it fails closed (the router from step 7).

let alice: Company;
let carol: Company;
let bob: Company;

beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

const others = (me: Company) => [alice, carol, bob].filter((c) => c !== me).map((c) => c.marker);
const text = (result: ToolResult<unknown>) => JSON.stringify(result);

describe("every tool shows each company its own data and nothing of the others'", () => {
  it("Alice sees her data and none of Carol's or Bob's", async () => {
    await expectEveryReadToolScoped(asUser(alice.user), others(alice));
  });

  it("Bob sees his data, including his own private product, and none of Alice's or Carol's", async () => {
    await expectEveryReadToolScoped(asUser(bob.user), others(bob));
    const mine = await callTool("list_products", { search: "Bob Secret" }, asUser(bob.user));
    expect(text(mine)).toContain(bob.privateSku);
  });

  it("writes land in the company's own rows and nowhere else", async () => {
    const count = (orgId: string) => asSuperuser(async (c) => Number((await c.query("select count(*) from purchase_orders where org_id = $1", [orgId])).rows[0].count));
    const carolBefore = await count(carol.user.orgId);
    const aliceBefore = await count(alice.user.orgId);
    await expectCreatePurchaseOrderScoped(asUser(alice.user));
    expect(await count(alice.user.orgId)).toBe(aliceBefore + 1);
    expect(await count(carol.user.orgId)).toBe(carolBefore);
    const moved = await callTool("record_stock_movement", { product: "OIL-1L", kind: "sale", quantity: 1 }, asUser(alice.user));
    expect(moved.isError, moved.content[0]?.text).toBeFalsy();
    const carolOil = await callTool<{ product: { on_hand: number } }>("get_product", { product: "OIL-1L" }, asUser(carol.user));
    const aliceOil = await callTool<{ product: { on_hand: number } }>("get_product", { product: "OIL-1L" }, asUser(alice.user));
    expect(aliceOil.structuredContent!.product.on_hand).toBe(carolOil.structuredContent!.product.on_hand - 1);
  });
});

describe("guessed IDs", () => {
  it("another company's SKU is 'not found', worded exactly like one that doesn't exist", async () => {
    for (const [me, victim] of [
      [alice, carol],
      [alice, bob],
      [bob, alice],
    ] as const) {
      const guessed = await callTool("get_product", { product: victim.privateSku }, asUser(me.user));
      const nowhere = await callTool("get_product", { product: "PRIV-0" }, asUser(me.user));
      expect(guessed.isError).toBe(true);
      expect(text(guessed)).not.toContain(victim.marker);
      expect(guessed.content[0]!.text.replace(victim.privateSku, "X")).toBe(nowhere.content[0]!.text.replace("PRIV-0", "X"));
    }
  });

  it("a PO number every company has (PO-0002) gives each company its own order", async () => {
    const bobPo = await callTool("create_purchase_order", { supplier: "Bob Secret Supplies", lines: [{ product: bob.privateSku, quantity: 5 }] }, asUser(bob.user));
    expect(bobPo.isError, bobPo.content[0]?.text).toBeFalsy();
    const bobNumber = (bobPo.structuredContent as { po_number: string }).po_number;
    // Alice asks for Bob's new number: she has no such order, or her own with that number.
    const guessed = await callTool("get_purchase_order", { po_number: bobNumber }, asUser(alice.user));
    expect(text(guessed)).not.toContain("Bob Secret");
    const mine = await callTool<{ supplier: { name: string } }>("get_purchase_order", { po_number: "PO-0002" }, asUser(alice.user));
    const bobs = await callTool<{ supplier: { name: string } }>("get_purchase_order", { po_number: "PO-0002" }, asUser(bob.user));
    expect(mine.isError).toBeFalsy();
    expect(bobs.isError).toBeFalsy();
    expect(mine.structuredContent!.supplier.name).toBe(bobs.structuredContent!.supplier.name);
  });

  it("guessed resource URIs and prompt names are refused: the only resources are the data-free widget pages", async () => {
    // resources/list answers with the widget pages only: the same HTML for
    // everyone, holding no company data (test/widgets.test.ts).
    const listed = await mcpRequest(alice.user.accessToken, "resources/list", {});
    const resources = ((await listed.json()) as { result: { resources: Array<{ uri: string }> } }).result.resources;
    expect(resources.map((r) => r.uri).sort()).toEqual([
      "ui://inventory/dashboard.html",
      "ui://inventory/my-plan.html",
      "ui://inventory/po-card.html",
      "ui://inventory/reorder-form.html",
      "ui://inventory/stock-table.html",
    ]);

    const attempts: Array<[string, Record<string, unknown>, string | undefined]> = [
      ...[`stockroom://products/${carol.privateSku}`, `notes://${bob.user.orgId}/1`, `stockroom://org/${bob.user.orgId}/settings`, `ui://inventory/${bob.user.orgId}.html`].map(
        (uri): [string, Record<string, unknown>, string] => ["resources/read", { uri }, uri],
      ),
      ["prompts/get", { name: "company_report", arguments: { org_id: bob.user.orgId } }, "company_report"],
    ];
    for (const [method, params, name] of attempts) {
      const response = await mcpRequest(alice.user.accessToken, method, params, name);
      const body = await response.text();
      // A JSON-RPC error (resource not found, or method not found for prompts), never data.
      expect(body, `${method} ${name ?? ""}`).toMatch(/"error":\{"code":-32/);
      expect(body).not.toContain("Secret");
      expect(body).not.toContain('"contents"');
    }
  });
});

/** A raw /mcp request, for replies that aren't HTTP 200. */
function mcpRequest(token: string, method: string, params: Record<string, unknown>, name?: string): Promise<Response> {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
  };
  return exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(name && { "mcp-name": name }),
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
    }),
  );
}

describe("KV keys and settings", () => {
  it("one company's settings change never shows in another's", async () => {
    const changed = await callTool<{ settings: { currency: string } }>("update_company_settings", { currency: "USD" }, asUser(alice.user));
    expect(changed.structuredContent!.settings.currency).toBe("USD");
    for (const other of [carol, bob]) {
      const theirs = await callTool<{ settings: { currency: string } }>("get_company_settings", {}, asUser(other.user));
      expect(theirs.structuredContent!.settings.currency, other.marker).toBe("PKR");
    }
    // And Alice reads her own change back (through the cache).
    const again = await callTool<{ settings: { currency: string } }>("get_company_settings", {}, asUser(alice.user));
    expect(again.structuredContent!.settings.currency).toBe("USD");
  });

  it("every KV key the server wrote starts with its own company", async () => {
    for (const c of [alice, carol, bob]) await callTool("get_company_settings", {}, asUser(c.user));
    const { keys } = await env.TENANT_CACHE.list();
    expect(keys.length).toBeGreaterThan(0);
    for (const { name } of keys) expect(name).toMatch(/^org:[^:]+:/);
    const owners = new Set(keys.map((k) => k.name.split(":")[1]));
    for (const c of [alice, carol, bob]) expect(owners.has(c.user.orgId), c.marker).toBe(true);
  });

  it("a value planted under another company's key is never read by this one", async () => {
    await env.TENANT_CACHE.put(settingsKey(bob.user), JSON.stringify({ currency: "XXX", deliveryReminderDays: 1 }));
    const result = await callTool<{ settings: { currency: string } }>("get_company_settings", {}, asUser(carol.user));
    expect(result.structuredContent!.settings.currency).not.toBe("XXX");
  });
});

describe("a query with its WHERE clause removed is still held by row-level security", () => {
  it("as Alice's company, a bare SELECT returns no row of Carol's or Bob's", async () => {
    await asConnector(alice.user.orgId, async (client) => {
      const { rows } = await client.query<{ name: string; org_id: string }>("select name, org_id from suppliers");
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([alice.user.orgId]));
      expect(rows.map((r) => r.name)).not.toContain("Carol Secret Supplies");
      const moves = await client.query<{ org_id: string }>("select org_id from stock_movements");
      expect(new Set(moves.rows.map((r) => r.org_id))).toEqual(new Set([alice.user.orgId]));
    });
  });
});

describe("the company comes only from the token", () => {
  it("a tool argument naming another company is ignored: the reply is still the caller's own", async () => {
    for (const args of [{ org_id: bob.user.orgId }, { orgId: carol.user.orgId }, { company: carol.user.orgId, user_id: carol.user.userId }]) {
      const result = await callTool("list_products", { limit: 50, ...args }, asUser(alice.user));
      expect(text(result)).not.toMatch(/Bob Secret|Carol Secret/);
      if (!result.isError) expect(text(result)).toContain("OIL-1L");
    }
  });

  it("picking a company you don't belong to on the select-company page is refused", async () => {
    const refused = await chooseCompany(alice.user, bob.user.orgId);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    // Connecting again still gives a token for Alice's own company.
    const again = await connectAs(alice.user, alice.user.orgId);
    expect(again.orgId).toBe(alice.user.orgId);
  });

  it("a token for a company the user has since left stops working on the next call", async () => {
    // Bob's token speaks for Bob's company. Take his membership away (as if
    // another admin removed him) and his still-valid token is refused.
    await env.AUTH_DB.prepare('UPDATE "member" SET "userId" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind(carol.user.userId, bob.user.userId, bob.user.orgId)
      .run();
    try {
      const response = await mcpRequest(bob.user.accessToken, "tools/list", {});
      expect(response.status).toBe(403);
    } finally {
      await env.AUTH_DB.prepare('UPDATE "member" SET "userId" = ? WHERE "userId" = ? AND "organizationId" = ?')
        .bind(bob.user.userId, carol.user.userId, bob.user.orgId)
        .run();
    }
  });
});

describe("a company routed to a database binding that doesn't exist", () => {
  it("gets an error, and nothing is read from or written to the shared database instead", async () => {
    await makeDedicated(carol.user.orgId, "TENANT_DB_MISSING");
    try {
      const before = await asSuperuser(async (c) => Number((await c.query("select count(*) from stock_movements where org_id = $1", [carol.user.orgId])).rows[0].count));
      const listed = await callTool("list_products", { limit: 5 }, asUser(carol.user));
      expect(listed.isError).toBe(true);
      expect(text(listed)).not.toContain("OIL-1L");
      const moved = await callTool("record_stock_movement", { product: "OIL-1L", kind: "sale", quantity: 1 }, asUser(carol.user));
      expect(moved.isError).toBe(true);
      const after = await asSuperuser(async (c) => Number((await c.query("select count(*) from stock_movements where org_id = $1", [carol.user.orgId])).rows[0].count));
      expect(after).toBe(before);
    } finally {
      await env.AUTH_DB.prepare('DELETE FROM "tenant" WHERE "org_id" = ?').bind(carol.user.orgId).run();
    }
  });
});
