import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// 2026-07-28 spec: har request apne _meta mein protocol version aur client capabilities bhejti hai.
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1" },
};

async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const res = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: META } }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: number; result: { content: { text: string }[]; isError?: boolean } };
}

describe("step 01 server", () => {
  it("greets by name in English", async () => {
    const body = await callTool(1, "greet", { name: "Noor" });
    expect(body.result.content[0].text).toBe("👋 Hello, Noor! Welcome to Noor's MCP server. 🌸");
  });

  it("keeps no state: 20 concurrent greets each get their own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i}`);
    const results = await Promise.all(names.map((n, i) => callTool(i, "greet", { name: n })));
    results.forEach((body, i) => {
      expect(body.id).toBe(i);
      expect(body.result.content[0].text).toContain(`Hello, ${names[i]}!`);
    });
  });

  it("returns a clear error for a bad timezone", async () => {
    const body = await callTool(99, "get_time", { timezone: "Mars/Olympus" });
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("is not a valid IANA timezone");
  });
});
