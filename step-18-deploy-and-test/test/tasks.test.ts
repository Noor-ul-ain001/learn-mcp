import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ReportSummary } from "../src/reports/contracts";
import type { SignedInUser } from "./auth-flow";
import { callTool, callToolAsTaskClient, taskRpc } from "./mcp-client";
import { asSuperuser } from "./pg";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// Step 14: the report Workflow as an MCP task (io.modelcontextprotocol/tasks).
// A task belongs to the company and user who started it; tasks/get, update
// and cancel find nothing for anyone else.

type Task = {
  resultType?: string;
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: unknown } }>;
  result?: { content: Array<{ text: string }>; structuredContent?: { summary: ReportSummary | null; stage: string }; isError?: boolean };
};

let alice: Company, carol: Company, bob: Company;
beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

const as = (u: SignedInUser) => asUser(u);
const get = (u: SignedInUser, taskId: string) => taskRpc<Task>("tasks/get", { taskId }, as(u));

/** Starts a report task as `u`, returning the task handle. */
async function startTask(u: SignedInUser, year: number, toYear?: number): Promise<Task> {
  const reply = await callToolAsTaskClient<Task & { content: unknown[] }>("generate_sales_report", toYear ? { year, to_year: toYear } : { year }, as(u));
  expect(reply.error).toBeUndefined();
  return reply.result!;
}

/** Polls tasks/get until the task leaves "working". */
async function settle(u: SignedInUser, taskId: string): Promise<Task> {
  for (let i = 0; i < 80; i++) {
    const task = (await get(u, taskId)).result!;
    if (task.status !== "working") return task;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`task ${taskId} is still working`);
}

const orderCount = (c: Company, from: number, to: number) =>
  asSuperuser(async (client) => {
    const { rows } = await client.query("select count(*)::int as n from orders where org_id = $1 and extract(year from order_date) between $2 and $3", [c.user.orgId, from, to]);
    return rows[0].n as number;
  }, c.database);

describe("generate_sales_report as a task", () => {
  it("returns a task handle at once to a client that declares Tasks, and the report as the task's result", async () => {
    const task = await startTask(alice.user, 2026);
    expect(task).toMatchObject({ resultType: "task", status: "working", ttlMs: expect.any(Number), pollIntervalMs: 3000 });
    expect(task.taskId).toMatch(/^[0-9a-f-]{36}$/);

    const done = await settle(alice.user, task.taskId);
    expect(done).toMatchObject({ resultType: "complete", taskId: task.taskId, status: "completed" });
    expect(done.result!.isError).toBeFalsy();
    expect(done.result!.content[0]!.text).toContain("an admin of the company must approve it");
    expect(done.result!.structuredContent!.summary!.orders).toBe(await orderCount(alice, 2026, 2026));

    // The step 13 fallback sees the same report.
    const status = await callTool<{ stage: string }>("get_report_status", { report_id: task.taskId }, as(alice.user));
    expect(status.structuredContent!.stage).toBe("waiting_for_approval");
  });

  it("gives a client without Tasks an ordinary result, and keeps it to one year", async () => {
    const plain = await callTool<{ report_id: string }>("generate_sales_report", { year: 2026 }, as(carol.user));
    expect(plain.isError, plain.content[0]?.text).toBeFalsy();
    expect(plain.content[0]!.text).toContain("get_report_status");
    expect((plain as unknown as { resultType?: string }).resultType ?? "complete").toBe("complete");

    const wide = await callTool("generate_sales_report", { year: 2025, to_year: 2026 }, as(carol.user));
    expect(wide.isError).toBe(true);
    expect(wide.content[0]!.text).toContain("can't show the confirmation");
  });

  it("refuses tasks/get from a client that didn't declare Tasks (-32021)", async () => {
    const task = await startTask(alice.user, 2025);
    // Sent by hand: without the capability the SDK refuses it before our
    // handler runs (HTTP 400, -32021); requireTasks() is the second lock.
    const response = await as(alice.user)(
      new Request("http://example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tasks/get", "Mcp-Name": task.taskId },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tasks/get",
          params: { taskId: task.taskId, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0" } } },
        }),
      }),
    );
    const body = await response.text();
    expect(response.status).toBe(400);
    expect(JSON.parse(body).error).toEqual({
      code: -32021,
      message: "Missing required client capability",
      data: { requiredCapabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } } },
    });
  });
});

describe("input_required: a report of more than one year asks first", () => {
  it("asks with an elicitation form stating the size, and builds both years once confirmed", async () => {
    const task = await startTask(alice.user, 2025, 2026);
    const asking = await settle(alice.user, task.taskId);
    expect(asking.status).toBe("input_required");
    const request = asking.inputRequests!["confirm-size"]!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    const orders = await orderCount(alice, 2025, 2026);
    expect(request.params.message).toContain(`2 years (2025 to 2026) and ${orders} orders`);

    const ack = await taskRpc("tasks/update", { taskId: task.taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } }, as(alice.user));
    expect(ack.error).toBeUndefined();
    expect(ack.result).toMatchObject({ resultType: "complete" });

    const done = await settle(alice.user, task.taskId);
    expect(done.status).toBe("completed");
    const summary = done.result!.structuredContent!.summary!;
    expect(summary.orders).toBe(orders);
    expect(summary.by_month).toHaveLength(24);
  });

  it("cancels the report when the user declines", async () => {
    const task = await startTask(carol.user, 2025, 2026);
    expect((await settle(carol.user, task.taskId)).status).toBe("input_required");
    await taskRpc("tasks/update", { taskId: task.taskId, inputResponses: { "confirm-size": { action: "decline" } } }, as(carol.user));
    const ended = await settle(carol.user, task.taskId);
    expect(ended).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("chose not to build") });
  });

  it("cancels the report when its user was removed while it waited, or the answer names someone else (dedicated tier)", async () => {
    for (const [who, expected] of [
      ["removed", "no longer a member"],
      ["someone else", "did not come from the person"],
    ] as const) {
      const starter = await joinAsMember(bob.user, `Wes Waiting ${who}`);
      const task = await startTask(starter, 2025, 2026);
      expect((await settle(starter, task.taskId)).status).toBe("input_required");
      let answerFrom = starter.userId;
      if (who === "removed") {
        await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(starter.userId, bob.user.orgId).run();
        // They can't reach tasks/update any more (the /mcp guard refuses them),
        // but an answer that arrives anyway is checked by the Workflow too.
        const blocked = await taskRpc("tasks/update", { taskId: task.taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } }, as(starter)).catch((e: unknown) => e);
        expect(JSON.stringify(blocked)).not.toContain('"resultType":"complete"');
      } else {
        answerFrom = bob.user.userId;
      }
      await (await env.SALES_REPORT.get(task.taskId)).sendEvent({ type: "confirm", payload: { userId: answerFrom, confirm: true } });
      const status = await callTool<{ stage: string; reason: string }>("get_report_status", { report_id: task.taskId }, as(bob.user));
      for (let i = 0; i < 40 && status.structuredContent!.stage === "needs_confirmation"; i++) {
        await new Promise((r) => setTimeout(r, 250));
        Object.assign(status, await callTool("get_report_status", { report_id: task.taskId }, as(bob.user)));
      }
      expect(status.structuredContent).toMatchObject({ stage: "cancelled", reason: expect.stringContaining(expected) });
    }
  });
});

describe("cancellation", () => {
  it("terminates the Workflow run and reports the task cancelled", async () => {
    const task = await startTask(alice.user, 2025, 2026);
    expect((await settle(alice.user, task.taskId)).status).toBe("input_required");
    const ack = await taskRpc("tasks/cancel", { taskId: task.taskId }, as(alice.user));
    expect(ack.result).toMatchObject({ resultType: "complete" });

    expect((await (await env.SALES_REPORT.get(task.taskId)).status()).status).toBe("terminated");
    expect((await get(alice.user, task.taskId)).result).toMatchObject({ status: "cancelled", statusMessage: "Cancelled at the user's request." });
  });
});

describe("tenant isolation", () => {
  it("refuses another company's task id, and a colleague's, in tasks/get, tasks/update and tasks/cancel", async () => {
    const task = await startTask(alice.user, 2025, 2026);
    expect((await settle(alice.user, task.taskId)).status).toBe("input_required");
    const colleague = await joinAsMember(alice.user, "Cleo Colleague");

    for (const other of [carol.user, bob.user, colleague]) {
      for (const [method, extra] of [
        ["tasks/get", {}],
        ["tasks/update", { inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } }],
        ["tasks/cancel", {}],
      ] as const) {
        const reply = await taskRpc(method, { taskId: task.taskId, ...extra }, as(other));
        expect(reply.error, `${method} by another user`).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
        expect(JSON.stringify(reply)).not.toContain(alice.marker);
      }
    }
    // A made-up id gets exactly the same answer.
    expect((await get(carol.user, crypto.randomUUID())).error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });

    // Nothing the others sent reached Alice's run: it still waits for her.
    expect((await get(alice.user, task.taskId)).result!.status).toBe("input_required");
    expect((await (await env.SALES_REPORT.get(task.taskId)).status()).status).not.toBe("terminated");
    await taskRpc("tasks/cancel", { taskId: task.taskId }, as(alice.user));
  });
});
