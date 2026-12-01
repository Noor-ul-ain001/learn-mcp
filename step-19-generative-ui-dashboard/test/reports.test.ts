// Step 13: the year-end sales report as a Cloudflare Workflow. Covers the totals, a full run through the tools
// (start, check, approve, publish), a retried step, an approval that never comes, authority re-checked at publish
// time (demotion) and at the start (removal), and tenant isolation of status and approval.
import { env } from "cloudflare:workers";
import { introspectWorkflowInstance } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_EVENT, combine, recordReport, type ReportParams } from "../src/report-workflow";
import type { TenantContext } from "../src/tenant";
import { asOwner, deleteCompanyData, orgOf, seedOrders, signUpAndConnect, tool } from "./helpers";

type Co = { token: string; org: string; userId: string };
let a: Co;
let b: Co;
const setRole = (userId: string, role: string) => env.AUTH_DB.prepare(`UPDATE member SET role = ? WHERE userId = ?`).bind(role, userId).run();
const ctxOf = (co: Co): TenantContext => ({ orgId: co.org, userId: co.userId, role: "admin", tier: "shared", databaseBinding: null, requestId: `req-${crypto.randomUUID()}` });
const reportRow = (id: string) => asOwner(async (db) => (await db.query(`SELECT status, reason, summary FROM sales_reports WHERE report_id = $1`, [id])).rows[0]);

async function waitForStatus(token: string, reportId: string, want: string) {
  for (let i = 0; i < 60; i++) {
    const r = await tool(token, "get_report_status", { report_id: reportId });
    if (r.structuredContent?.status === want) return r;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`report did not reach ${want} in 60 seconds`);
}

/** Report row aur Workflow instance seedha (tool ke baghair), taake test instance ko pehle se "modify" kar sake. */
async function startDirect(co: Co, year = 2026) {
  const reportId = crypto.randomUUID();
  const ctx = ctxOf(co);
  await recordReport(ctx, reportId, `${year}-01-01`, `${year}-11-30`);
  const params: ReportParams = { envelope: { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId }, reportId, from: `${year}-01-01`, to: `${year}-11-30` };
  return { reportId, params };
}

beforeAll(async () => {
  const ua = await signUpAndConnect("ReportA");
  const ub = await signUpAndConnect("ReportB");
  a = { token: ua.token, userId: ua.userId, org: await orgOf(ua.userId) };
  b = { token: ub.token, userId: ub.userId, org: await orgOf(ub.userId) };
  await seedOrders(a.org, 3); // 3 orders in Nov 2026, each 2 × 500 = 1000
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(a.org);
  await deleteCompanyData(b.org);
}, 60_000);

describe("step 13: report totals", () => {
  it("combines pages into months, top products and top customers", () => {
    const s = combine({ from: "2026-01-01", to: "2026-12-31" }, [
      { cursor: 2, more: true, orders: 2, months: { "2026-01": { revenue: 100, orders: 2 } }, products: { Rice: { revenue: 100, quantity: 4 } }, customers: { Ali: { revenue: 100, orders: 2 } } },
      { cursor: 3, more: false, orders: 1, months: { "2026-01": { revenue: 50, orders: 1 }, "2025-12": { revenue: 0, orders: 0 } }, products: { Oil: { revenue: 300, quantity: 1 } }, customers: { Ali: { revenue: 50, orders: 1 } } },
    ]);
    expect(s).toMatchObject({ year: 2026, orders: 3, revenue: 150 });
    expect(s.months.map((m) => m.month)).toEqual(["2025-12", "2026-01"]);
    expect(s.topProducts[0]).toEqual({ product: "Oil", revenue: 300, quantity: 1 });
    expect(s.topCustomers).toEqual([{ customer: "Ali", revenue: 150, orders: 3 }]);
  });
});

describe("step 13: a report from start to published, through the tools", () => {
  it("starts, builds, waits for an admin, and publishes after approval", async () => {
    const start = await tool(a.token, "start_sales_report", { year: 2026 });
    expect(start.isError).toBeFalsy();
    const id = start.structuredContent.reportId as string;

    // Not yet approvable while running is fine either way; once built it waits.
    const built = await waitForStatus(a.token, id, "awaiting_approval");
    expect(built.structuredContent.summary).toMatchObject({ year: 2026, from: "2026-01-01", orders: 3, revenue: 3000 });
    expect(built.structuredContent.summary.topCustomers[0]).toMatchObject({ customer: "Test Customer", revenue: 3000, orders: 3 });
    expect(built.structuredContent.startedBy).toBe("you");

    // Another company can neither see nor approve it.
    expect((await tool(b.token, "get_report_status", { report_id: id })).isError).toBe(true);
    const foreign = await tool(b.token, "approve_report", { report_id: id });
    expect(foreign.isError).toBe(true);
    expect(foreign.content[0].text).toContain("No report");

    // A member (not admin) may not approve.
    await setRole(a.userId, "member");
    try {
      const r = await tool(a.token, "approve_report", { report_id: id });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("403");
    } finally {
      await setRole(a.userId, "admin");
    }

    const ok = await tool(a.token, "approve_report", { report_id: id });
    expect(ok.isError).toBeFalsy();
    const published = await waitForStatus(a.token, id, "published");
    expect(published.structuredContent).toMatchObject({ approvedBy: "you", reason: null });
    expect(published.structuredContent.publishedAt).toBeTruthy();
    // Approving again changes nothing.
    expect((await tool(a.token, "approve_report", { report_id: id })).content[0].text).toContain("already published");
  }, 150_000);

  it("refuses a future year and an empty status", async () => {
    expect((await tool(a.token, "start_sales_report", { year: 2999 })).isError).toBe(true);
    expect((await tool(b.token, "get_report_status", {})).isError).toBe(true);
  });
});

describe("step 13: durable steps", () => {
  it("a failed step is retried and the run still completes", async () => {
    const { reportId, params } = await startDirect(a);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await instance.modify(async (m) => {
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is briefly unreachable"), 1);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: a.userId, requestId: "req-retry" } });
    });
    await env.SALES_REPORT.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await reportRow(reportId)).toMatchObject({ status: "published", summary: { orders: 3, revenue: 3000 } });
  }, 120_000);

  it("an approval that never comes ends the run as expired", async () => {
    const { reportId, params } = await startDirect(a);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await env.SALES_REPORT.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await reportRow(reportId)).toMatchObject({ status: "expired", reason: expect.stringContaining("No admin approved") });
  }, 120_000);
});

describe("step 13: authority is re-checked at run time", () => {
  it("an approver demoted before publish time is refused, and nothing is published", async () => {
    const { reportId, params } = await startDirect(a);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: a.userId, requestId: "req-demoted" } });
    });
    await setRole(a.userId, "member"); // the approver (also the starter, still a member) loses admin
    try {
      await env.SALES_REPORT.create({ id: reportId, params });
      await instance.waitForStatus("complete");
    } finally {
      await setRole(a.userId, "admin");
    }
    expect(await reportRow(reportId)).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer an admin") });
  }, 120_000);

  it("a starter removed from the company stops the run before it reads any data", async () => {
    const { reportId, params } = await startDirect(a);
    const row = await env.AUTH_DB.prepare(`SELECT * FROM member WHERE userId = ?`).bind(a.userId).first<Record<string, unknown>>();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(a.userId).run();
    try {
      await env.SALES_REPORT.create({ id: reportId, params });
      await instance.waitForStatus("complete");
    } finally {
      const cols = Object.keys(row!);
      await env.AUTH_DB.prepare(`INSERT INTO member (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => row![c])).run();
    }
    expect(await reportRow(reportId)).toMatchObject({ status: "refused", summary: null, reason: expect.stringContaining("no longer a member") });
  }, 120_000);
});
