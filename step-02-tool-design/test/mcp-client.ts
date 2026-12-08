import { exports } from "cloudflare:workers";
import { expect } from "vitest";

// A tiny MCP client for tests: it sends 2026-07-28 JSON-RPC requests straight
// to the Worker's fetch handler, with no network and no session.

const PROTOCOL_VERSION = "2026-07-28";

// Every 2026-07-28 request describes itself: protocol version, client
// capabilities and client info travel in _meta.
const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
};

export interface ToolResult<T> {
  content: Array<{ type: string; text: string }>;
  structuredContent?: T;
  isError?: boolean;
}

export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface JsonRpcReply<R> {
  jsonrpc: "2.0";
  id: number;
  result?: R;
  error?: { code: number; message: string };
}

let nextRequestId = 1;

async function send<R>(method: string, params: Record<string, unknown>, name?: string): Promise<R> {
  const id = nextRequestId++;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    // The SDK checks these headers against the body.
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;

  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: requestMeta } }),
  });
  expect(response.status).toBe(200);

  const reply = parseMcpBody<R>(await response.text());
  expect(reply.error).toBeUndefined();
  expect(reply.id).toBe(id);
  return reply.result as R;
}

/** Reads a JSON-RPC reply sent either as plain JSON or as one SSE event. */
function parseMcpBody<R>(text: string): JsonRpcReply<R> {
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text) as JsonRpcReply<R>;
}

export function callTool<T>(name: string, args: Record<string, unknown>): Promise<ToolResult<T>> {
  return send<ToolResult<T>>("tools/call", { name, arguments: args }, name);
}

export async function listTools(): Promise<ListedTool[]> {
  const result = await send<{ tools: ListedTool[] }>("tools/list", {});
  return result.tools;
}
