import { afterEach, describe, expect, it, vi } from "vitest";
import { logError, logInfo } from "../src/observability/log";
import { inSpan } from "../src/observability/trace";
import { callTool } from "./mcp-client";

// Step 17: the observability helpers. Spans must never change what the code
// they wrap returns or throws, and log lines must be JSON with ids only.

afterEach(() => vi.restoreAllMocks());

function captureLogs(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args) => void lines.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args) => void lines.push(args.join(" ")));
  return lines;
}

describe("inSpan (unit)", () => {
  it("returns what the work returns", async () => {
    await expect(inSpan("test.ok", { a: 1 }, async () => 42)).resolves.toBe(42);
  });

  it("rethrows the work's own error unchanged", async () => {
    const boom = new TypeError("row value that must not leak");
    await expect(inSpan("test.fail", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
  });
});

describe("structured logs (unit)", () => {
  it("writes one JSON object per line, with a level and an event", () => {
    const lines = captureLogs();
    logInfo("unit_event", { org: "org-1", count: 3 });
    logError("unit_failure", { error: "TypeError" });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { level: "info", event: "unit_event", org: "org-1", count: 3 },
      { level: "error", event: "unit_failure", error: "TypeError" },
    ]);
  });
});

describe("tool_call log (integration over MCP)", () => {
  it("logs tool, tier, outcome and duration, but never the arguments", async () => {
    const lines = captureLogs();
    const secretish = "Karachi-Unique-Customer-Name-7731";
    await callTool("list_products", { search: secretish });
    const call = lines.map((l) => (l.startsWith("{") ? (JSON.parse(l) as Record<string, unknown>) : {})).find((l) => l.event === "tool_call");
    expect(call).toMatchObject({ level: "info", tool: "list_products", tier: "shared", write: false, outcome: "ok" });
    expect(typeof call?.durationMs).toBe("number");
    expect(lines.join("\n")).not.toContain(secretish);
  });
});
