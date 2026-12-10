import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { settingsKey } from "../../src/settings";
import { chooseCompany, connectAs } from "../auth-flow";
import { callTool, type ToolResult } from "../mcp-client";
import { asConnector, asSuperuser } from "../pg";
import { expectCreateOrderScoped, expectEveryReadToolScoped } from "../tool-matrix";
import { asUser, makeDedicated, setUpCompanies, type Company } from "./companies";

// The cross-tenant suite (book lessons 18.13 and 19.12). Act as one company
// and try every way across the line into another: through every tool, by
// guessing order numbers and resource URIs, through KV, with a query that
// has no WHERE clause, by picking a company you don't belong to, and by
// naming one in a tool argument. Every attempt must fail.
//
// Two tiers are in play: Alice and Carol share one database, kept apart by
// row-level security; Bob has his own database. TENANCY.md records the
// results and the bugs planted to prove the suite catches them.

let alice: Company;
let carol: Company;
let bob: Company;

beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

const others = (me: Company) => [alice, carol, bob].filter((c) => c !== me).map((c) => c.marker);
const text = (result: ToolResult<unknown>) => JSON.stringify(result);

describe("every tool shows each company its own data and nothing of the others'", () => {
  it("shared tier: Alice sees her data and none of Carol's (same database) or Bob's (his own)", async () => {
    await expectEveryReadToolScoped(asUser(alice.user), others(alice));
  });

  it("dedicated tier: Bob sees his data, read from his own database, and none of Alice's or Carol's", async () => {
    await expectEveryReadToolScoped(asUser(bob.user), others(bob));
    const mine = await callTool("list_orders", { customer: "Bob Secret" }, asUser(bob.user));
    expect(text(mine)).toContain(bob.privateOrderNo);
  });

  it("writes land in the company's own database and nowhere else", async () => {
    await expectCreateOrderScoped(asUser(alice.user));
    await expectCreateOrderScoped(asUser(bob.user));
    const count = (database: string, orgId: string) =>
      asSuperuser(async (c) => Number((await c.query("select count(*) from orders where org_id = $1", [orgId])).rows[0].count), database);
    // Bob's rows exist only in the enterprise database; Alice's only in the shared one.
    expect(await count(env.TEST_OWNER_DATABASE_URL, bob.user.orgId)).toBe(0);
    expect(await count(env.TEST_ENTERPRISE_OWNER_DATABASE_URL, bob.user.orgId)).toBeGreaterThan(0);
    expect(await count(env.TEST_ENTERPRISE_OWNER_DATABASE_URL, alice.user.orgId)).toBe(0);
    expect(await count(env.TEST_OWNER_DATABASE_URL, alice.user.orgId)).toBeGreaterThan(0);
  });
});

describe("guessed IDs", () => {
  it("another company's order number is 'not found', worded exactly like one that doesn't exist", async () => {
    for (const [me, victim] of [
      [alice, carol],
      [alice, bob],
      [bob, alice],
    ] as const) {
      const guessed = await callTool("get_order", { order_no: victim.privateOrderNo }, asUser(me.user));
      const nowhere = await callTool("get_order", { order_no: "T-0000000000000-000" }, asUser(me.user));
      expect(guessed.isError).toBe(true);
      expect(text(guessed)).not.toContain(victim.marker);
      expect(guessed.content[0]!.text.replace(victim.privateOrderNo, "X")).toBe(nowhere.content[0]!.text.replace("T-0000000000000-000", "X"));
    }
  });

  it("a number every company has (SO-0001) gives each company its own order", async () => {
    const mine = await callTool<{ customer: string }>("get_order", { order_no: "SO-0001" }, asUser(alice.user));
    const bobs = await callTool<{ customer: string }>("get_order", { order_no: "SO-0001" }, asUser(bob.user));
    expect(mine.isError).toBeFalsy();
    expect(bobs.isError).toBeFalsy();
    // Same sample data, so the same customer, but each read from its own rows.
    expect(mine.structuredContent!.customer).toBe(bobs.structuredContent!.customer);
  });

  it("guessed resource URIs and prompt names are refused: the only resources are the data-free widget pages", async () => {
    // Step 9: resources/list now answers, with the three widget pages only.
    // They are the same HTML for everyone and hold no company data
    // (test/widgets.test.ts), so there is still no resource to guess at.
    const listed = await mcpRequest(alice.user.accessToken, "resources/list", {});
    const resources = ((await listed.json()) as { result: { resources: Array<{ uri: string }> } }).result.resources;
    expect(resources.map((r) => r.uri).sort()).toEqual([
      "ui://stockroom/dashboard.html",
      "ui://stockroom/my-plan.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/task-status.html",
    ]);

    const attempts: Array<[string, Record<string, unknown>, string | undefined]> = [
      ...[`stockroom://orders/${carol.privateOrderNo}`, `notes://${bob.user.orgId}/1`, `stockroom://org/${bob.user.orgId}/settings`, `ui://stockroom/${bob.user.orgId}.html`].map(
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
  it("one company's settings change never shows in another's, on either tier", async () => {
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
    await env.TENANT_CACHE.put(settingsKey(bob.user), JSON.stringify({ currency: "XXX", fiscalYearStartMonth: 1, salesThreshold: 1 }));
    const result = await callTool<{ settings: { currency: string } }>("get_company_settings", {}, asUser(carol.user));
    expect(result.structuredContent!.settings.currency).not.toBe("XXX");
  });
});

describe("a query with its WHERE clause removed is still held by row-level security", () => {
  it("as Alice's company, a bare SELECT on the shared database returns no row of Carol's", async () => {
    await asConnector(alice.user.orgId, async (client) => {
      const { rows } = await client.query<{ name: string; org_id: string }>("select name, org_id from customers");
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([alice.user.orgId]));
      expect(rows.map((r) => r.name)).not.toContain("Carol Secret Traders");
    });
  });

  it("the same on Bob's database: another company set there sees none of Bob's rows", async () => {
    await asConnector(
      alice.user.orgId,
      async (client) => {
        const { rows } = await client.query("select * from orders");
        expect(rows).toEqual([]);
      },
      env.TEST_ENTERPRISE_OWNER_DATABASE_URL,
    );
  });
});

describe("the company comes only from the token", () => {
  it("a tool argument naming another company is ignored: the reply is still the caller's own", async () => {
    for (const args of [{ org_id: bob.user.orgId }, { orgId: carol.user.orgId }, { company: carol.user.orgId, user_id: carol.user.userId }]) {
      const result = await callTool("list_orders", { limit: 50, ...args }, asUser(alice.user));
      expect(text(result)).not.toMatch(/Bob Secret|Carol Secret/);
      if (!result.isError) expect(text(result)).toContain("SO-");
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

describe("a dedicated company whose database is missing", () => {
  it("gets an error, and nothing is read from or written to the shared database instead", async () => {
    await makeDedicated(carol.user.orgId, "TENANT_DB_MISSING");
    try {
      const before = await asSuperuser(async (c) => Number((await c.query("select count(*) from orders where org_id = $1", [carol.user.orgId])).rows[0].count));
      const listed = await callTool("list_orders", { limit: 5 }, asUser(carol.user));
      expect(listed.isError).toBe(true);
      expect(text(listed)).not.toContain("SO-");
      const created = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, asUser(carol.user));
      expect(created.isError).toBe(true);
      const after = await asSuperuser(async (c) => Number((await c.query("select count(*) from orders where org_id = $1", [carol.user.orgId])).rows[0].count));
      expect(after).toBe(before);
    } finally {
      await env.AUTH_DB.prepare('DELETE FROM "tenant" WHERE "org_id" = ?').bind(carol.user.orgId).run();
    }
  });
});
