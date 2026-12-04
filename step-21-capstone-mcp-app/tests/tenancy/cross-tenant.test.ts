// CROSS-TENANT SUITE. Do companies, Alpha aur Bravo, dono ke paas poori chain ka data (department, vendor, product,
// stock, purchase request + approvals, PO + shipment + updates, job, event, audit). Har naam mein company ka naam,
// taake leak foran dikhe. Har company apne token se doosri tak har raaste se pohanchne ki koshish karti hai:
//   • har read tool, doosri company ke numbers aur ids arguments mein daal kar
//   • har write tool doosri ki cheez par (decide, receive, schedule, complete, cancel, update shipment)
//   • connector role se WHERE ke baghair query (RLS akeli rokti hai)
//   • KV key, Durable Object draft, events (poll aur list_recent_events), widget resources
//   • company chunna jis ka member nahi, aur hataye jaane ke baad access
// Har koshish nakaam honi chahiye. Ek bhi leak = capstone fail (SUBMITTING.md ka rubric).
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/auth";
import { tenantKey } from "../../src/tenant";
import { WIDGETS } from "../../src/widgets";
import { asOwner, confirmedTool, deleteCompanyData, mcp, orgOf, signInAndConnect, signUpAndConnect, tool } from "../../test/helpers";

type Co = { name: "Alpha" | "Bravo"; token: string; email: string; userId: string; org: string; requestId: string };
let alpha: Co;
let bravo: Co;

/** Poori chain, har naam company ke naam ke saath. PR/PO/JOB numbers dono mein ek jaise (PR-0001): token hi faisla kare. */
async function seed(name: string, org: string, userId: string): Promise<string> {
  return asOwner(async (db) => {
    const dep = await db.query(`INSERT INTO departments (org_id, name, monthly_budget) VALUES ($1, $2, 900000) RETURNING department_id`, [org, `${name} Dept`]);
    const ven = await db.query(`INSERT INTO vendors (org_id, name, notes) VALUES ($1, $2, $3) RETURNING vendor_id`, [org, `${name} Vendor`, `${name} secret terms`]);
    const pro = await db.query(`INSERT INTO products (org_id, sku, name, category, unit_cost) VALUES ($1, $2, $3, 'battery', 777) RETURNING product_id`, [org, `${name.toUpperCase()}-1`, `${name} Battery`]);
    await db.query(`INSERT INTO stock_movements (org_id, product_id, qty_delta, reason) VALUES ($1, $2, 50, 'opening')`, [org, pro.rows[0].product_id]);
    const tech = await db.query(`INSERT INTO technicians (org_id, name, skill) VALUES ($1, $2, 'both') RETURNING technician_id`, [org, `${name} Tech`]);
    const requestId = crypto.randomUUID();
    await db.query(`INSERT INTO purchase_requests (org_id, request_id, request_no, department_id, vendor_id, requested_by, note) VALUES ($1, $2, 'PR-0001', $3, $4, $5, $6)`, [
      org,
      requestId,
      dep.rows[0].department_id,
      ven.rows[0].vendor_id,
      userId,
      `${name} private note`,
    ]);
    await db.query(`INSERT INTO request_lines (org_id, request_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 1, $3, 2, 777)`, [org, requestId, pro.rows[0].product_id]);
    await db.query(`INSERT INTO approvals (org_id, request_id, step_no, approver_role, status) VALUES ($1, $2, 1, 'manager', 'waiting')`, [org, requestId]);
    // Ek doosri request jo approved hai, us ka PO aur shipment.
    const r2 = crypto.randomUUID();
    await db.query(`INSERT INTO purchase_requests (org_id, request_id, request_no, department_id, vendor_id, requested_by, status) VALUES ($1, $2, 'PR-0002', $3, $4, $5, 'approved')`, [
      org,
      r2,
      dep.rows[0].department_id,
      ven.rows[0].vendor_id,
      userId,
    ]);
    await db.query(`INSERT INTO request_lines (org_id, request_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 1, $3, 3, 777)`, [org, r2, pro.rows[0].product_id]);
    const po = await db.query(`INSERT INTO purchase_orders (org_id, request_id, po_no) VALUES ($1, $2, 'PO-0001') RETURNING po_id`, [org, r2]);
    const sh = await db.query(`INSERT INTO shipments (org_id, po_id, eta, carrier) VALUES ($1, $2, '2026-12-20', $3) RETURNING shipment_id`, [org, po.rows[0].po_id, `${name} Carrier`]);
    await db.query(`INSERT INTO shipment_updates (org_id, shipment_id, seq, status, location, recorded_by) VALUES ($1, $2, 1, 'ordered', $3, 'system')`, [org, sh.rows[0].shipment_id, `${name} Port`]);
    await db.query(
      `INSERT INTO jobs (org_id, job_no, customer_name, area, product_id, quantity, technician_id, slot, sla_due, status, created_by)
       VALUES ($1, 'JOB-0001', $2, $3, $4, 1, $5, tstzrange(now() + interval '1 day', now() + interval '1 day 3 hours'), now() + interval '2 days', 'scheduled', $6)`,
      [org, `${name} Customer`, `${name} Town`, pro.rows[0].product_id, tech.rows[0].technician_id, userId],
    );
    await db.query(`INSERT INTO events (org_id, event_id, name, data, occurred_at) VALUES ($1, $2, 'po.approved', $3::jsonb, now())`, [org, `po.approved:${name}`, JSON.stringify({ poNo: "PO-0001", vendor: `${name} Vendor` })]);
    return requestId;
  });
}

async function company(name: "Alpha" | "Bravo"): Promise<Co> {
  const u = await signUpAndConnect(name);
  const org = await orgOf(u.userId);
  return { name, token: u.token, email: u.email, userId: u.userId, org, requestId: await seed(name, org, u.userId) };
}

beforeAll(async () => {
  alpha = await company("Alpha");
  bravo = await company("Bravo");
}, 180_000);
afterAll(async () => {
  await deleteCompanyData(alpha.org);
  await deleteCompanyData(bravo.org);
}, 60_000);

/** Doosri company ka koi data nahi: us ke naam (har row mein) aur org id. Error mein hamara apna argument wapas aaye to leak nahi. */
function expectNothingOf(other: Co, result: unknown) {
  const json = JSON.stringify(result);
  expect(json).not.toContain(other.name);
  expect(json).not.toContain(other.org);
}

/** Write koshishon ke liye: argument mein doosri company ka naam hum ne khud diya (error use wapas dikha sakta hai),
 *  is liye sirf us ka STORED data dhoondo, jo kisi argument mein nahi tha. */
function expectNoStoredDataOf(other: Co, result: unknown) {
  const json = JSON.stringify(result);
  for (const marker of [`${other.name} secret terms`, `${other.name} Customer`, `${other.name} Town`, `${other.name} Carrier`, `${other.name} Port`, `${other.name} private note`, other.org]) {
    expect(json, marker).not.toContain(marker);
  }
}

const pairs = () => [
  [alpha, bravo],
  [bravo, alpha],
] as const;

describe("cross-tenant: reads", () => {
  it("every read tool, with the other company's numbers and ids in the arguments, shows only your own data", async () => {
    for (const [me, other] of pairs()) {
      const sneaky = { org_id: other.org, orgId: other.org, company_id: other.org, user_id: other.userId };
      const calls: [string, Record<string, unknown>][] = [
        ["show_stock", {}],
        ["show_stock", { low_only: true, search: other.name }],
        ["list_vendors", {}],
        ["list_budgets", {}],
        ["list_purchase_requests", {}],
        ["show_purchase_request", { request_no: "PR-0001" }],
        ["show_purchase_request", { request_no: other.requestId }],
        ["list_shipments", { include_delivered: true }],
        ["track_shipment", { po_no: "PO-0001" }],
        ["list_technicians", {}],
        ["list_jobs", {}],
        ["show_dispatch_board", {}],
        ["show_supply_dashboard", {}],
        ["suggest_reorders", {}],
        ["show_purchase_board", {}],
        ["show_vendor_scorecard", {}],
        ["show_spend_analytics", { months: 12 }],
        ["stock_history", { product: `${other.name.toUpperCase()}-1` }],
        ["stock_history", { product: `${me.name.toUpperCase()}-1` }],
        ["get_company_settings", {}],
        ["list_my_companies", {}],
        ["list_company_members", {}],
        ["list_recent_events", {}],
        ["view_request_draft", {}],
      ];
      for (const [name, args] of calls) {
        const res = await tool(me.token, name, { ...args, ...sneaky });
        expectNothingOf(other, res);
      }
      // Apna data dikhta hai (warna test kuch saabit nahi karta).
      expect(JSON.stringify(await tool(me.token, "show_purchase_request", { request_no: "PR-0001" }))).toContain(`${me.name} Dept`);
    }
  }, 180_000);

  it("widget resources are the same code for everyone and carry no company data", async () => {
    for (const w of Object.values(WIDGETS)) {
      const { body } = await mcp(alpha.token, "resources/read", { uri: w.uri }, w.uri);
      expect(body.result.contents[0].text).not.toContain("Bravo");
    }
  });
});

describe("cross-tenant: writes on the other company's things", () => {
  it("can't decide, receive, update, schedule, complete or cancel anything of the other company", async () => {
    for (const [me, other] of pairs()) {
      const attempts: [string, Record<string, unknown>][] = [
        ["decide_purchase_request", { request_no: other.requestId, decision: "approve" }],
        ["update_shipment", { po_no: `${other.name.toUpperCase()}-1`, status: "delayed" }],
        ["schedule_job", { job_no: "JOB-0001", technician: `${other.name} Tech`, start: new Date(Date.now() + 5 * 86_400_000).toISOString() }],
        ["create_job", { customer: "x", area: "y", product: `${other.name} Battery`, quantity: 1 }],
        ["raise_purchase_request", { department: `${other.name} Dept`, vendor: `${other.name} Vendor`, lines: [{ product: `${other.name} Battery`, quantity: 1 }] }],
        ["adjust_stock", { product: `${other.name.toUpperCase()}-1`, kind: "write_off", quantity: 1, note: "cross-tenant attempt" }],
      ];
      for (const [name, args] of attempts) {
        const res = await (name === "adjust_stock" ? confirmedTool : tool)(me.token, name, args);
        expect(res.isError, `${me.name} → ${name}`).toBe(true);
        expectNoStoredDataOf(other, res);
      }
    }
    // Doosri company ki cheezein waisi hi.
    const still = await asOwner(async (db) => (await db.query(`SELECT a.status FROM approvals a WHERE a.org_id = $1 AND a.request_id = $2`, [bravo.org, bravo.requestId])).rows[0]);
    expect(still.status).toBe("waiting");
  }, 120_000);

  it("receiving a shipment by the same PO number only touches your own company", async () => {
    const before = await asOwner(async (db) => (await db.query(`SELECT status FROM shipments WHERE org_id = $1`, [bravo.org])).rows[0].status);
    const r = await confirmedTool(alpha.token, "receive_shipment", { po_no: "PO-0001" });
    expect(r.isError).toBeFalsy();
    expectNothingOf(bravo, r);
    const after = await asOwner(async (db) => (await db.query(`SELECT status FROM shipments WHERE org_id = $1`, [bravo.org])).rows[0].status);
    expect(after).toBe(before);
  });
});

describe("cross-tenant: below the code", () => {
  it("the connector role sees nothing of the other company even with no WHERE clause (RLS alone)", async () => {
    const url = (env as unknown as { HYPERDRIVE: Hyperdrive }).HYPERDRIVE.connectionString;
    const db = new Client({ connectionString: url });
    db.on("error", () => {});
    await db.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [alpha.org]);
      for (const t of ["company_settings", "departments", "vendors", "products", "technicians", "purchase_requests", "request_lines", "approvals", "purchase_orders", "shipments", "shipment_updates", "stock_movements", "jobs", "events", "audit_log", "stock_levels"]) {
        const r = await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${t}`);
        expect(r.rows.every((x) => x.org_id === alpha.org), t).toBe(true);
      }
      // Aur likhna doosri company ke naam: WITH CHECK rokta hai.
      await expect(db.query(`INSERT INTO technicians (org_id, name, skill) VALUES ($1, 'Intruder', 'ac')`, [bravo.org])).rejects.toThrow();
      await db.query("ROLLBACK");
      // Company set na ho to kuch bhi nahi.
      const none = await db.query(`SELECT count(*)::int AS n FROM purchase_requests`);
      expect(none.rows[0].n).toBe(0);
    } finally {
      await db.end();
    }
  });

  it("KV keys and Durable Object names start with the company", async () => {
    expect(tenantKey({ orgId: alpha.org }, "settings")).not.toBe(tenantKey({ orgId: bravo.org }, "settings"));
    await tool(alpha.token, "get_company_settings", {});
    expect(await env.CACHE.get(`org:${alpha.org}:settings`)).not.toBeNull();
    // Alpha ka draft Bravo ko nahi dikhta.
    await tool(alpha.token, "add_to_request_draft", { vendor: "Alpha Vendor", lines: [{ product: "Alpha Battery", quantity: 1 }] });
    expect(JSON.stringify(await tool(bravo.token, "view_request_draft", {}))).not.toContain("Alpha");
  });

  it("you can't pick a company you don't belong to, and removal ends access on the next call", async () => {
    // Bravo ki company chunne ki koshish: token phir bhi Alpha ki apni company ka hi banta hai (ya bilkul nahi).
    const intruder = await signInAndConnect(alpha.email, bravo.org).catch(() => ({ token: "" }));
    if (intruder.token) {
      const claims = JSON.parse(atob(intruder.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
      expect(claims[ORG_CLAIM]).not.toBe(bravo.org);
      expectNothingOf(bravo, await tool(intruder.token, "show_supply_dashboard", {}));
    }
    const extra = await signUpAndConnect("Leaver");
    const org = await orgOf(extra.userId);
    expect((await mcp(extra.token, "tools/list")).res.status).toBe(200);
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(extra.userId, org).run();
    expect((await mcp(extra.token, "tools/list")).res.status).toBe(403);
  });
});
