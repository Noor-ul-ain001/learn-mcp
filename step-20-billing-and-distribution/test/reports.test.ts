import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { ReportStatus } from "../src/reports/contracts";
import { callTool } from "./mcp-client";
import { asSuperuser } from "./pg";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// Step 13: the generate_sales_report Workflow. Driven through its three tools;
// the Workflow test helpers (introspectWorkflow) let a test wait for a step,
// fail a step on purpose, or time out the approval wait.

const YEAR = 2026;
let alice: Company, carol: Company, bob: Company;
beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

type Started = { report_id: string };
const status = async (c: { accessToken: string } & Parameters<typeof asUser>[0], id?: string) =>
  callTool<ReportStatus>("get_report_status", id ? { report_id: id } : {}, asUser(c));

/** The company's own totals for the year, straight from its database as the owner. */
const truth = (c: Company) =>
  asSuperuser(async (client) => {
    const { rows } = await client.query(
      `select count(distinct o.order_id)::int as orders, round(sum(i.quantity * i.unit_price), 2)::float8 as revenue
         from orders o join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
        where o.org_id = $1 and extract(year from o.order_date) = $2`,
      [c.user.orgId, YEAR],
    );
    return rows[0] as { orders: number; revenue: number };
  }, c.database);

/** Runs `work` with every Workflow run started meanwhile under test control. */
async function withRuns(setup: (m: Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]>[0]) => Promise<void>, work: (runs: Awaited<ReturnType<typeof introspectWorkflow>>) => Promise<void>) {
  const runs = await introspectWorkflow(env.SALES_REPORT);
  try {
    await runs.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await setup(m);
    });
    await work(runs);
  } finally {
    await runs.dispose();
  }
}

describe("a year-end report, start to publish", () => {
  it("reads the year in pages, waits for approval, and publishes when an admin approves", async () => {
    await withRuns(async () => {}, async (runs) => {
      const started = await callTool<Started>("start_sales_report", { year: YEAR }, asUser(alice.user));
      expect(started.isError, started.content[0]?.text).toBeFalsy();
      const id = started.structuredContent!.report_id;
      const [run] = await runs.get();

      // More than 100 orders: at least two "read orders page" steps.
      await run!.waitForStepResult({ name: "read orders page 2" });
      await run!.waitForStepResult({ name: "save the report" });
      const ready = (await status(alice.user, id)).structuredContent!;
      expect(ready).toMatchObject({ stage: "waiting_for_approval", finished: false, started_by_you: true, year: YEAR });
      const expected = await truth(alice);
      expect(ready.summary!.orders).toBe(expected.orders);
      expect(ready.summary!.revenue).toBeCloseTo(expected.revenue, 2);
      expect(ready.summary!.by_month).toHaveLength(12);
      expect(ready.summary!.by_month.reduce((n, m) => n + m.orders, 0)).toBe(expected.orders);
      expect(ready.summary!.top_products.length).toBeGreaterThan(0);

      const approved = await callTool("approve_report", { report_id: id }, asUser(alice.user));
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ reportId: id, stage: "published" });
      expect((await status(alice.user, id)).structuredContent).toMatchObject({ stage: "published", finished: true, approved_by_you: true, published_at: expect.any(String) });

      // Approving again changes nothing.
      const again = await callTool<{ approval_sent: boolean }>("approve_report", { report_id: id }, asUser(alice.user));
      expect(again.structuredContent!.approval_sent).toBe(false);
    });
  });

  it("lets any member see the company's report, only admins approve, and no other company see or approve it", async () => {
    const id = (await status(alice.user)).structuredContent!.report_id;
    const member = await joinAsMember(alice.user, "Mo Member");
    expect((await status(member, id)).structuredContent!.stage).toBe("published");
    expect((await callTool("approve_report", { report_id: id }, asUser(member))).content[0]!.text).toContain("Forbidden (403)");

    for (const other of [carol, bob]) {
      const peek = await status(other.user, id);
      expect(peek.isError).toBe(true);
      expect(peek.content[0]!.text).toContain("No report");
      const approve = await callTool("approve_report", { report_id: id }, asUser(other.user)); // both are admins of their own company
      expect(approve.isError).toBe(true);
      expect(approve.content[0]!.text).toContain("No report");
      expect(JSON.stringify([peek, approve])).not.toContain(alice.marker);
    }
  });

  it("refuses a year in the future", async () => {
    const result = await callTool("start_sales_report", { year: new Date().getUTCFullYear() + 1 }, asUser(alice.user));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("in the future");
  });
});

describe("authority at publish time", () => {
  it("doesn't publish when the approver was demoted before publishing", async () => {
    const admin = await joinAsMember(carol.user, "Ada Approver");
    await withRuns(
      async (m) => m.mockEvent({ type: "approve", payload: { approverId: admin.userId, requestId: "test-request" } }),
      async (runs) => {
        // The approver is demoted to member after approving, before the publish step runs.
        await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "userId" = ? AND "organizationId" = ?').bind(admin.userId, carol.user.orgId).run();
        const id = (await callTool<Started>("start_sales_report", { year: YEAR }, asUser(carol.user))).structuredContent!.report_id;
        const [run] = await runs.get();
        await run!.waitForStatus("complete");
        expect(await run!.getOutput()).toEqual({ reportId: id, stage: "refused" });
        expect((await status(carol.user, id)).structuredContent).toMatchObject({ stage: "refused", finished: true, reason: expect.stringContaining("no longer an admin") });
      },
    );
  });

  it("doesn't publish when the person who started it was removed while it waited (dedicated tier)", async () => {
    const starter = await joinAsMember(bob.user, "Sam Starter");
    await withRuns(async () => {}, async (runs) => {
      const id = (await callTool<Started>("start_sales_report", { year: YEAR }, asUser(starter))).structuredContent!.report_id;
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "save the report" });
      expect((await status(bob.user, id)).structuredContent!.summary!.orders).toBe((await truth(bob)).orders);

      await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(starter.userId, bob.user.orgId).run();
      expect((await callTool("approve_report", { report_id: id }, asUser(bob.user))).isError).toBeFalsy();
      await run!.waitForStatus("complete");
      expect((await status(bob.user, id)).structuredContent).toMatchObject({ stage: "refused", reason: expect.stringContaining("no longer a member") });
    });
  });
});

describe("durability", () => {
  it("retries a failed step and goes on; an approval that never comes expires the report", async () => {
    await withRuns(
      async (m) => {
        await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is unreachable"), 2);
        await m.forceEventTimeout({ name: "wait for approval" });
      },
      async (runs) => {
        const id = (await callTool<Started>("start_sales_report", { year: YEAR }, asUser(alice.user))).structuredContent!.report_id;
        const [run] = await runs.get();
        // Failed twice, then succeeded on the third try.
        await run!.waitForStepResult({ name: "read orders page 1" });
        await run!.waitForStatus("complete");
        expect(await run!.getOutput()).toEqual({ reportId: id, stage: "expired" });
        const report = (await status(alice.user, id)).structuredContent!;
        expect(report).toMatchObject({ stage: "expired", reason: expect.stringContaining("within 7 days") });
        expect(report.summary!.orders).toBe((await truth(alice)).orders);
      },
    );
  });

  it("records a step that fails every retry as failed, and ends the run as errored", async () => {
    await withRuns(
      async (m) => m.mockStepError({ name: "compute the totals" }, new Error("out of memory"), 4),
      async (runs) => {
        const id = (await callTool<Started>("start_sales_report", { year: YEAR }, asUser(carol.user))).structuredContent!.report_id;
        const [run] = await runs.get();
        await run!.waitForStatus("errored");
        expect((await status(carol.user, id)).structuredContent).toMatchObject({ stage: "failed", finished: true, reason: expect.stringContaining("failed after several tries") });
      },
    );
  });
});
