// Step 17: observability. Har tool call ki ek structured JSON line (tool, user, waqt, nateeja, error ki qism),
// database aur queue ke spans, aur logs mein kabhi arguments, emails, customer ke naam ya tokens nahi.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { span } from "../src/observe";
import { deleteCompanyData, orgOf, seedOneSale, signUpAndConnect, tool } from "./helpers";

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
  await seedOneSale(org, "shared", "Secret Customer Name");
}, 120_000);

afterAll(() => deleteCompanyData(org), 60_000);

describe("step 17: structured logs and spans", () => {
  it("logs one tool_call line per call, with ids, duration and outcome, and a db span", async () => {
    const lines = await captureLogs(() => tool(u.token, "list_orders", { customer: "Secret Customer Name", limit: 5 }));
    const entries = json(lines);
    const call = entries.find((e) => e.event === "tool_call" && e.tool === "list_orders");
    expect(call).toMatchObject({ orgId: org, userId: u.userId, outcome: "ok" });
    expect(typeof call!.durationMs).toBe("number");
    expect(typeof call!.requestId).toBe("string");
    expect(entries.some((e) => e.span === "db.transaction" && e.orgId === org && e.ok === true)).toBe(true);
  });

  it("records an error type (never the message) for a failed call", async () => {
    const lines = await captureLogs(() => tool(u.token, "list_orders", { from: "2026-12-31", to: "2026-01-01" }));
    const call = json(lines).find((e) => e.event === "tool_call" && e.tool === "list_orders");
    expect(call).toMatchObject({ outcome: "error", errorType: "tool_error" });
    expect(JSON.stringify(call)).not.toContain("after");
  });

  it("never writes arguments, emails, customer names or tokens to the logs", async () => {
    const lines = await captureLogs(async () => {
      await tool(u.token, "list_orders", { customer: "Secret Customer Name", limit: 5 });
      await tool(u.token, "create_order", { customer: "Secret Customer Name", items: [{ product: "Test Product", quantity: 1 }], note: "call me at 0300-1234567" });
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
