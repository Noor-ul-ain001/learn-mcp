import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Every 2026-07-28 request describes itself: protocol version, client
// capabilities and client info travel in _meta, with no session.
const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
};

interface GreetResult {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content: Array<{ type: string; text: string }>;
    structuredContent?: { greeting: string; name: string };
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

/** Sends one tools/call for greet straight to the Worker's fetch handler. */
async function callGreet(id: number, name: string): Promise<GreetResult> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      // The SDK checks these headers against the body.
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name }, _meta: requestMeta },
    }),
  });
  expect(response.status).toBe(200);
  return parseMcpBody(await response.text());
}

/** Reads a JSON-RPC reply sent either as plain JSON or as one SSE event. */
function parseMcpBody(text: string): GreetResult {
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text) as GreetResult;
}

describe("stateless MCP server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same isolate.
    const replies = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    replies.forEach((reply, i) => {
      const name = names[i];
      expect(reply.error).toBeUndefined();
      expect(reply.id).toBe(i + 1);
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent).toEqual({
        greeting: `Hello, ${name}! Welcome to Stockroom.`,
        name,
      });
      expect(reply.result?.content[0]?.text).toBe(`Hello, ${name}! Welcome to Stockroom.`);
    });

    // No two replies may share a greeting.
    const greetings = new Set(replies.map((r) => r.result?.structuredContent?.greeting));
    expect(greetings.size).toBe(names.length);
  });

  it("returns 404 outside /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
