import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { asOwner, deleteCompanyData, mcp, orgOf, seedOneSale, seedOrders, signUpAndConnect, tool, B } from "./helpers";

describe("step 06: auth", () => {
  it("rejects /mcp without a token, pointing to the protected resource metadata", async () => {
    const { res } = await mcp(null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${B}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects a forged token", async () => {
    const { res } = await mcp("abc.def.ghi", "tools/list");
    expect(res.status).toBe(401);
  });

  it("publishes OAuth discovery metadata", async () => {
    const prm = (await (await exports.default.fetch(`${B}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    expect(prm.resource).toBe(`${B}/mcp`);
    const as = (await (await exports.default.fetch(`${B}/.well-known/oauth-authorization-server/api/auth`)).json()) as any;
    expect(as.issuer).toBe(`${B}/api/auth`);
    expect(as.client_id_metadata_document_supported).toBe(true);
    expect(as.registration_endpoint).toBeDefined();
  });

  it("lists the sales, company and admin tools; only the write tools are not read-only", async () => {
    const { token } = await signUpAndConnect("Ali");
    const { body } = await mcp(token, "tools/list");
    const tools = body.result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "clear_draft", "compare_designs", "create_order", "describe_schema", "find_products", "generate_sales_report",
      "get_company_playbook", "get_company_settings", "get_import_status", "get_my_plan", "get_report_status", "get_sales_summary", "invite_member", "list_company_members", "list_my_companies", "list_orders",
      "list_recent_events", "open_order_form", "remove_member", "search_sales_policy", "show_sales_dashboard", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings", "upgrade_plan", "view_draft",
    ]);
    // Likhne wale tools (create_order, settings, invite, remove, policy document) ke ilawa sab read-only.
    const writes = ["create_order", "update_company_settings", "update_company_playbook", "add_to_draft", "clear_draft", "submit_draft", "invite_member", "remove_member", "add_policy_document", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report", "upgrade_plan"];
    for (const t of tools) expect(t.annotations?.readOnlyHint, t.name).toBe(!writes.includes(t.name));
    const create = tools.find((t) => t.name === "create_order") as { annotations: Record<string, boolean> };
    expect(create.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
  });

  it("describes the schema with org_id in every primary key", async () => {
    const { token } = await signUpAndConnect("Ali");
    const res = await tool(token, "describe_schema", {});
    expect(res.isError).toBeFalsy();
    const tables = res.structuredContent.tables as { table: string; constraints: { definition: string }[] }[];
    expect(tables.map((t) => t.table)).toEqual(["categories", "products", "customers", "orders", "order_items"]);
    for (const t of tables) {
      expect(t.constraints.find((c) => c.definition.startsWith("PRIMARY KEY"))?.definition).toContain("org_id");
    }
  });

  it("refuses a question that is not on the list (no free-form SQL)", async () => {
    const { token } = await signUpAndConnect("Ali");
    const { body } = await mcp(token, "tools/call", { name: "answer_business_question", arguments: { question: "SELECT * FROM customers" } }, "answer_business_question");
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });

  it("compare_designs shows the two-cities anomaly from the spreadsheet", async () => {
    const { token } = await signUpAndConnect("Ali");
    const res = await tool(token, "compare_designs", { comparison: "customer_cities" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.findings.join(" ")).toContain("Karachi Foods");
    // Naye user ki company khaali hai: normalized taraf kisi aur company ka data nahi aata.
    expect(res.structuredContent.normalized).toEqual([]);
  });
});

describe("step 06: list_orders and get_sales_summary", () => {
  it("pages through orders with a cursor, newest first, with no repeats or gaps", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    try {
      await seedOrders(org, 5);
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await tool(ali.token, "list_orders", cursor ? { limit: 2, cursor } : { limit: 2 });
        expect(res.isError).toBeFalsy();
        seen.push(...res.structuredContent.orders.map((o: { orderNo: string }) => o.orderNo));
        cursor = res.structuredContent.nextCursor;
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(3); // 2 + 2 + 1
      expect(seen).toEqual(["T-5", "T-4", "T-3", "T-2", "T-1"]);
    } finally {
      await deleteCompanyData(org);
    }
  });

  it("filters by date range and customer, and summarizes by month", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    try {
      await seedOrders(org, 5); // T-1..T-5 on 2026-11-01..05, 2 × 500 each
      const ranged = await tool(ali.token, "list_orders", { from: "2026-11-02", to: "2026-11-03" });
      expect(ranged.structuredContent.orders.map((o: { orderNo: string }) => o.orderNo)).toEqual(["T-3", "T-2"]);
      const byCustomer = await tool(ali.token, "list_orders", { customer: "test customer" });
      expect(byCustomer.structuredContent.orders).toHaveLength(5);
      expect((await tool(ali.token, "list_orders", { customer: "Nobody" })).structuredContent.orders).toEqual([]);

      const summary = await tool(ali.token, "get_sales_summary", { group_by: "month" });
      expect(summary.structuredContent.rows).toEqual([{ month: "2026-11", revenue: 5000, orders: 5, units: 10 }]);
      expect(summary.structuredContent.total).toEqual({ revenue: 5000, orders: 5 });
    } finally {
      await deleteCompanyData(org);
    }
  });

  it("returns clear, recoverable errors for a bad cursor or a reversed date range", async () => {
    const { token } = await signUpAndConnect("Ali");
    const bad = await tool(token, "list_orders", { cursor: "not-a-cursor" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("without a cursor");
    const reversed = await tool(token, "get_sales_summary", { group_by: "product", from: "2026-11-05", to: "2026-11-01" });
    expect(reversed.isError).toBe(true);
    expect(reversed.content[0].text).toContain("after");
  });
});

describe("step 06: create_order", () => {
  it("saves the order and its lines together, copying today's list price into each line", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    try {
      await seedOneSale(org); // Test Customer, Test Product @ 500, order T-1
      const res = await tool(ali.token, "create_order", { customer: "test customer", order_date: "2026-11-10", items: [{ product: "TEST PRODUCT", quantity: 3 }] });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        orderNo: "SO-0001",
        customer: "Test Customer",
        items: [{ lineNo: 1, product: "Test Product", quantity: 3, unitPrice: 500, lineTotal: 1500 }],
        total: 1500,
      });

      // Catalog price badli: purana order apni 500 wali price par rehta hai.
      await asOwner((db) => db.query(`UPDATE products SET list_price = 900 WHERE org_id = $1`, [org]));
      const listed = await tool(ali.token, "list_orders", { from: "2026-11-10", to: "2026-11-10" });
      expect(listed.structuredContent.orders).toEqual([expect.objectContaining({ orderNo: "SO-0001", total: 1500 })]);
      // Naya order nayi price par.
      const next = await tool(ali.token, "create_order", { customer: "Test Customer", order_date: "2026-11-11", items: [{ product: "Test Product", quantity: 1 }] });
      expect(next.structuredContent).toMatchObject({ orderNo: "SO-0002", total: 900 });
    } finally {
      await deleteCompanyData(org);
    }
  });

  it("refuses unknown names and saves nothing", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    try {
      await seedOneSale(org);
      const res = await tool(ali.token, "create_order", { customer: "Test Customer", items: [{ product: "Test Product", quantity: 1 }, { product: "Gold Bar", quantity: 1 }] });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('"Gold Bar"');
      expect(res.content[0].text).toContain("Nothing was saved");
      const who = await tool(ali.token, "create_order", { customer: "Nobody Ltd", items: [{ product: "Test Product", quantity: 1 }] });
      expect(who.content[0].text).toContain('No customer named "Nobody Ltd"');
      const count = await asOwner((db) => db.query(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [org]));
      expect(count.rows[0].n).toBe(1); // sirf seed wala T-1
    } finally {
      await deleteCompanyData(org);
    }
  });

  it("rejects a future date, duplicate lines and bad quantities", async () => {
    const { token } = await signUpAndConnect("Ali");
    const future = await tool(token, "create_order", { customer: "X", order_date: "2099-01-01", items: [{ product: "Y", quantity: 1 }] });
    expect(future.content[0].text).toContain("in the future");
    const dup = await tool(token, "create_order", { customer: "X", items: [{ product: "Y", quantity: 1 }, { product: "y", quantity: 2 }] });
    expect(dup.content[0].text).toContain("appears twice");
    const { body } = await mcp(token, "tools/call", { name: "create_order", arguments: { customer: "X", items: [{ product: "Y", quantity: 0 }] } }, "create_order");
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });

  it("gives two orders placed at the same moment different numbers", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    try {
      await seedOneSale(org);
      const args = { customer: "Test Customer", items: [{ product: "Test Product", quantity: 1 }] };
      const [a, b] = await Promise.all([tool(ali.token, "create_order", args), tool(ali.token, "create_order", args)]);
      expect([a.structuredContent.orderNo, b.structuredContent.orderNo].sort()).toEqual(["SO-0001", "SO-0002"]);
    } finally {
      await deleteCompanyData(org);
    }
  });
});

describe("step 06: security", () => {
  it("answers a CORS preflight on /mcp without a token", async () => {
    const res = await exports.default.fetch(`${B}/mcp`, { method: "OPTIONS", headers: { origin: "https://inspector.example", "access-control-request-method": "POST" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  it("refuses sign-in from another site (CSRF)", async () => {
    const res = await exports.default.fetch(`${B}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ email: "a@example.com", password: "password123" }),
    });
    expect(res.status).toBe(403);
  });

  it("rate-limits repeated failed sign-ins", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await exports.default.fetch(`${B}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: B, "cf-connecting-ip": "10.9.9.9" },
        body: JSON.stringify({ email: "nobody@example.com", password: "wrongpass1" }),
      });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });
});

describe("step 06: isolation and roles", () => {
  it("one company never sees another company's sales (cross-tenant)", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const aliOrg = await orgOf(ali.userId);
    try {
      await seedOneSale(aliOrg);
      const aliAnswer = await tool(ali.token, "answer_business_question", { question: "best_customers" });
      expect(aliAnswer.structuredContent.rows).toEqual([expect.objectContaining({ customer: "Test Customer", revenue: 1000 })]);

      // Sara ki company ka koi data nahi: na Ali ka, na demo company ka.
      for (const question of ["best_customers", "monthly_revenue", "top_products"]) {
        expect((await tool(sara.token, "answer_business_question", { question })).structuredContent.rows).toEqual([]);
      }
      const saraSchema = await tool(sara.token, "describe_schema", {});
      expect(saraSchema.structuredContent.tables.every((t: { rowsInYourCompany: number }) => t.rowsInYourCompany === 0)).toBe(true);
    } finally {
      await deleteCompanyData(aliOrg);
    }
  });

  it("the database refuses a row that points at another company's row", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const [aliOrg, saraOrg] = [await orgOf(ali.userId), await orgOf(sara.userId)];
    try {
      const { customerId } = await seedOneSale(aliOrg);
      // Sara ki company ka order, Ali ki company ke customer ki taraf: composite foreign key mana karti hai.
      await expect(
        asOwner((db) => db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'X-1', $2, now())`, [saraOrg, customerId])),
      ).rejects.toThrow(/foreign key/);
    } finally {
      await deleteCompanyData(aliOrg);
      await deleteCompanyData(saraOrg);
    }
  });

  it("a member can't call the admin-only tool (role is checked on every request)", async () => {
    const sara = await signUpAndConnect("Sara");
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(sara.userId).run();
    const res = await tool(sara.token, "list_company_members", {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("403");
  });

  it("a removed user is refused on the next call, even with a valid token", async () => {
    const sara = await signUpAndConnect("Sara");
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(sara.userId).run();
    const { res } = await mcp(sara.token, "tools/list");
    expect(res.status).toBe(403);
  });
});
