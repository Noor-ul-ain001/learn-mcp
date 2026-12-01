// Step 14: the sales report as an MCP task (io.modelcontextprotocol/tasks). Covers task creation only for clients
// that declare the extension (plain tool result otherwise), tasks/get through to the finished report, the
// input_required size confirmation answered with tasks/update (accept, decline, wrong user, user removed while
// waiting), tasks/cancel terminating the Workflow run, and a task ID from another company refused by get and cancel.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_EVENT } from "../src/report-workflow";
import { CONFIRM_KEY, TASKS_EXTENSION } from "../src/tasks";
import { B, deleteCompanyData, orgOf, seedOrders, signInAndConnect, signUpAndConnect, tool } from "./helpers";

type Co = { token: string; org: string; userId: string; email: string };
let a: Co;
let b: Co;
let colleague: { token: string; userId: string }; // a second member of A's company
let rpcId = 1000;

const CAPS = { extensions: { [TASKS_EXTENSION]: {} } };

/** JSON-RPC to /mcp, with or without the Tasks extension in this request's client capabilities. */
async function rpc(token: string, method: string, params: Record<string, unknown>, withTasks = true) {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": withTasks ? CAPS : {},
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1" },
  };
  const name = typeof params.taskId === "string" ? params.taskId : typeof params.name === "string" ? params.name : "";
  const res = await exports.default.fetch(`${B}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      "mcp-name": name,
      host: new URL(B).host,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params: { ...params, _meta: meta } }),
  });
  return (await res.json()) as { result?: any; error?: { code: number; message: string; data?: any } };
}

const startTask = (co: { token: string }, from: string, to: string) => rpc(co.token, "tools/call", { name: "generate_sales_report", arguments: { from, to } });

async function waitTask(token: string, taskId: string, want: string[]) {
  for (let i = 0; i < 60; i++) {
    const r = await rpc(token, "tasks/get", { taskId });
    if (want.includes(r.result?.status)) return r.result;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`task did not reach ${want.join("/")} in 60 seconds`);
}

beforeAll(async () => {
  const ua = await signUpAndConnect("TaskA");
  const ub = await signUpAndConnect("TaskB");
  a = { ...ua, org: await orgOf(ua.userId) };
  b = { ...ub, org: await orgOf(ub.userId) };
  await seedOrders(a.org, 3); // 3 orders in Nov 2026, each 2 × 500 = 1000
  // A colleague: a second member of A's company, connected to A's company.
  const uc = await signUpAndConnect("TaskColleague");
  await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), a.org, uc.userId, Date.now())
    .run();
  colleague = { token: (await signInAndConnect(uc.email, a.org)).token, userId: uc.userId };
}, 180_000);

afterAll(async () => {
  await deleteCompanyData(a.org);
  await deleteCompanyData(b.org);
}, 60_000);

describe("step 14: tasks only for clients that declare the extension", () => {
  it("server/discover lists the Tasks extension", async () => {
    const r = await rpc(a.token, "server/discover", {});
    expect(r.result?.capabilities?.extensions?.[TASKS_EXTENSION]).toEqual({});
  });

  it("without the extension, generate_sales_report returns a plain result and tasks/* are refused with -32021", async () => {
    const r = await rpc(a.token, "tools/call", { name: "generate_sales_report", arguments: { from: "2026-11-01", to: "2026-11-30" } }, false);
    expect(r.result?.resultType ?? "complete").toBe("complete");
    expect(r.result?.isError).toBeFalsy();
    const reportId = r.result.structuredContent.reportId as string;
    const refused = await rpc(a.token, "tasks/get", { taskId: reportId }, false);
    expect(refused.error?.code).toBe(-32021);
    expect(refused.error?.data?.requiredCapabilities?.extensions?.[TASKS_EXTENSION]).toEqual({});
  });

  it("tool-level problems stay ordinary tool errors, not tasks", async () => {
    const r = await startTask(a, "2026-12-01", "2026-11-01");
    expect(r.result?.resultType).not.toBe("task");
    expect(r.result?.isError).toBe(true);
  });
});

describe("step 14: a report task from start to result", () => {
  it("returns a task handle at once, then tasks/get reports progress and the finished report", async () => {
    const created = await startTask(a, "2026-01-01", "2026-11-30");
    expect(created.result).toMatchObject({ resultType: "task", status: "working", ttlMs: expect.any(Number), pollIntervalMs: expect.any(Number) });
    const taskId = created.result.taskId as string;
    expect(created.result.createdAt).toBeTruthy();

    const done = await waitTask(a.token, taskId, ["completed"]);
    expect(done.resultType).toBe("complete");
    expect(done.result.isError).toBe(false);
    expect(done.result.structuredContent).toMatchObject({ reportId: taskId, status: "awaiting_approval", summary: { orders: 3, revenue: 3000 } });
    expect(done.result.content[0].text).toContain("waiting for an admin");
    // The user's real ID never reaches the model.
    expect(JSON.stringify(done)).not.toContain(a.userId);
  }, 120_000);
});

describe("step 14: size confirmation (input_required + tasks/update)", () => {
  it("a range longer than a year asks first, and an accepted answer from the starter continues the run", async () => {
    const created = await startTask(a, "2024-01-01", "2026-11-30");
    const taskId = created.result.taskId as string;
    const asking = await waitTask(a.token, taskId, ["input_required"]);
    const req = asking.inputRequests[CONFIRM_KEY];
    expect(req.method).toBe("elicitation/create");
    expect(req.params.mode).toBe("form");
    expect(req.params.message).toMatch(/1065 days .* 3 orders/);

    // A colleague in the same company may see the task, but may not answer for the starter.
    expect((await rpc(colleague.token, "tasks/get", { taskId })).result?.status).toBe("input_required");
    const wrongUser = await rpc(colleague.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } });
    expect(wrongUser.error?.code).toBe(-32602);

    // An unknown key is ignored (spec), the real answer continues the run.
    expect((await rpc(a.token, "tasks/update", { taskId, inputResponses: { "not-asked": { action: "accept" } } })).result).toEqual({ resultType: "complete" });
    expect((await rpc(a.token, "tasks/get", { taskId })).result.status).toBe("input_required");
    const ack = await rpc(a.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } });
    expect(ack.result).toEqual({ resultType: "complete" });
    const done = await waitTask(a.token, taskId, ["completed"]);
    expect(done.result.structuredContent.summary).toMatchObject({ from: "2024-01-01", to: "2026-11-30", orders: 3 });
  }, 150_000);

  it("a declined answer cancels the task", async () => {
    const taskId = (await startTask(a, "2023-01-01", "2026-11-30")).result.taskId as string;
    await waitTask(a.token, taskId, ["input_required"]);
    await rpc(a.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "decline" } } });
    const r = await waitTask(a.token, taskId, ["cancelled"]);
    expect(r.statusMessage).toContain("chose not to");
  }, 120_000);

  it("a starter removed while the task waited is cancelled with a clear reason", async () => {
    const taskId = (await startTask(a, "2022-01-01", "2026-11-30")).result.taskId as string;
    await waitTask(a.token, taskId, ["input_required"]);
    const row = await env.AUTH_DB.prepare(`SELECT * FROM member WHERE userId = ? AND organizationId = ?`).bind(a.userId, a.org).first<Record<string, unknown>>();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(a.userId, a.org).run();
    try {
      // The answer was sent just before the removal took effect (straight to the Workflow, as tasks/update would).
      await (await env.SALES_REPORT.get(taskId)).sendEvent({ type: CONFIRM_EVENT, payload: { accept: true, orgId: a.org, userId: a.userId, requestId: "req-late" } });
      for (let i = 0; i < 60; i++) {
        const r = await rpc(colleague.token, "tasks/get", { taskId });
        if (r.result?.status === "cancelled") {
          expect(r.result.statusMessage).toContain("removed from the company");
          return;
        }
        await new Promise((res) => setTimeout(res, 1000));
      }
      throw new Error("task was not cancelled");
    } finally {
      const cols = Object.keys(row!);
      await env.AUTH_DB.prepare(`INSERT INTO member (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => row![c])).run();
    }
  }, 150_000);
});

describe("step 14: cancellation and tenant isolation", () => {
  it("tasks/cancel terminates the Workflow run and the task ends cancelled", async () => {
    const taskId = (await startTask(a, "2021-01-01", "2026-11-30")).result.taskId as string;
    await waitTask(a.token, taskId, ["input_required"]); // parked on the confirmation, so it can't finish first
    expect((await rpc(a.token, "tasks/cancel", { taskId })).result).toEqual({ resultType: "complete" });
    const r = await waitTask(a.token, taskId, ["cancelled"]);
    expect(r.statusMessage).toContain("Cancelled by the user");
    expect((await (await env.SALES_REPORT.get(taskId)).status()).status).toBe("terminated");
  }, 120_000);

  it("a task ID from another company is refused by tasks/get, tasks/update and tasks/cancel", async () => {
    const taskId = (await startTask(a, "2020-01-01", "2026-11-30")).result.taskId as string;
    await waitTask(a.token, taskId, ["input_required"]);
    for (const [method, extra] of [
      ["tasks/get", {}],
      ["tasks/update", { inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } }],
      ["tasks/cancel", {}],
    ] as const) {
      const r = await rpc(b.token, method, { taskId, ...extra });
      expect(r.error?.code, method).toBe(-32602);
      expect(r.error?.message).toContain("not found");
    }
    // A's task is untouched by B's attempts.
    expect((await rpc(a.token, "tasks/get", { taskId })).result.status).toBe("input_required");
    expect((await (await env.SALES_REPORT.get(taskId)).status()).status).not.toBe("terminated");
    await rpc(a.token, "tasks/cancel", { taskId });
    // Unknown and malformed IDs get the same answer.
    expect((await rpc(a.token, "tasks/get", { taskId: crypto.randomUUID() })).error?.code).toBe(-32602);
    expect((await rpc(a.token, "tasks/get", { taskId: "not-a-uuid" })).error?.code).toBe(-32602);
  }, 120_000);

  it("the fallback status tool still works and hides user IDs", async () => {
    const r = await tool(a.token, "get_report_status", {});
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r)).not.toContain(a.userId);
  });
});
