// SupplyLoop observability (step 17 ka pattern). Har tool call ki ek structured JSON line (tool, user, waqt, nateeja, error ki qism),
// database aur queue ke spans, aur logs mein kabhi arguments, emails, customer ke naam ya tokens nahi.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { span } from "../src/observe";
import { deleteCompanyData, orgOf, seedCompany, signUpAndConnect, tool } from "./helpers";

let u: { token: string; userId: string; email: string };
let org: string;

/** Is call ke dauran likhi gayi saari log lines (console.log aur console.error). */
async function captureLogs(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const grab = (...args: unknown[]) => lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  const log = vi.spyOn(console, "log").mockImplementation(grab);
  const err = vi.spyOn(console, "error").mockImplementation(grab);
  try {
    await fn();
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
  return lines;
}
const json = (lines: string[]) =>
  lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as Record<string, unknown>];
    } catch {
      return [];
    }
  });

beforeAll(async () => {
  u = await signUpAndConnect("Observe");
  org = await orgOf(u.userId);
  await seedCompany(org);
}, 120_000);

afterAll(() => deleteCompanyData(org), 60_000);

describe("observability: structured logs and spans", () => {
  it("logs one tool_call line per call, with ids, duration and outcome, and a db span", async () => {
    const lines = await captureLogs(() => tool(u.token, "show_stock", { search: "Jinko" }));
    const entries = json(lines);
    const call = entries.find((e) => e.event === "tool_call" && e.tool === "show_stock");
    expect(call).toMatchObject({ orgId: org, userId: u.userId, outcome: "ok" });
    expect(typeof call!.durationMs).toBe("number");
    expect(typeof call!.requestId).toBe("string");
    expect(entries.some((e) => e.span === "db.transaction" && e.orgId === org && e.ok === true)).toBe(true);
  });

  it("records an error type (never the message) for a failed call", async () => {
    const lines = await captureLogs(() => tool(u.token, "create_job", { customer: "Secret Customer Name", area: "X", product: "No Such Product", quantity: 1 }));
    const call = json(lines).find((e) => e.event === "tool_call" && e.tool === "create_job");
    expect(call).toMatchObject({ outcome: "error", errorType: "tool_error" });
    expect(JSON.stringify(call)).not.toContain("No Such Product");
  });

  it("never writes arguments, emails, customer names or tokens to the logs", async () => {
    const lines = await captureLogs(async () => {
      await tool(u.token, "create_job", { customer: "Secret Customer Name", area: "DHA", product: "SP-550", quantity: 1, note: "call me at 0300-1234567" });
      await tool(u.token, "list_jobs", {});
      const job = (await tool(u.token, "list_jobs", {})).structuredContent.jobs[0].jobNo;
      await tool(u.token, "schedule_job", { job_no: job, technician: "Bilal", start: new Date(Date.now() + 86_400_000).toISOString() });
      await tool(u.token, "complete_job", { job_no: job });
    });
    const all = lines.join("\n");
    for (const secret of ["Secret Customer Name", u.email, u.token, "0300-1234567"]) expect(all, secret).not.toContain(secret);
    expect(json(lines).some((e) => e.span === "queue.send" && e.queue === "events")).toBe(true);
  });

  it("span() times work, logs ok:false with only the error type, and rethrows", async () => {
    const lines = await captureLogs(async () => {
      await expect(span("test.fail", { orgId: "o1" }, async () => { throw new TypeError("contains secret data"); })).rejects.toThrow("contains secret data");
      expect(await span("test.ok", { n: 1 }, async () => 42)).toBe(42);
    });
    const entries = json(lines);
    expect(entries.find((e) => e.span === "test.fail")).toMatchObject({ ok: false, errorType: "TypeError", orgId: "o1" });
    expect(entries.find((e) => e.span === "test.ok")).toMatchObject({ ok: true, n: 1 });
    expect(lines.join("\n")).not.toContain("contains secret data");
  });
});
