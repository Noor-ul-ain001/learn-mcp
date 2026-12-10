import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { SignedInUser } from "./auth-flow";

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
  _meta?: Record<string, unknown>;
}

export interface JsonRpcReply<R> {
  jsonrpc: "2.0";
  id: number;
  result?: R;
  error?: { code: number; message: string; data?: unknown };
}

let nextRequestId = 1;

/** Something that answers an MCP request: the Worker itself by default. */
export type McpFetch = (request: Request) => Promise<Response>;

// /mcp needs an access token. test/setup.ts signs a user in before each test
// file and stores them here; requests to the Worker carry their token unless a
// request already sets its own Authorization header.
let defaultUser: SignedInUser | undefined;
export function useSignedInUser(user: SignedInUser): void {
  defaultUser = user;
}
/** The user test/setup.ts signed in for this test file. */
export function currentUser(): SignedInUser {
  if (!defaultUser) throw new Error("No signed-in user: test/setup.ts should have signed one in.");
  return defaultUser;
}

/** Wraps an McpFetch so every request carries this access token. */
export function withToken(token: string, inner: McpFetch): McpFetch {
  return (request) => {
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${token}`);
    return inner(new Request(request, { headers }));
  };
}

const workerFetch: McpFetch = (request) => {
  if (defaultUser && !request.headers.has("authorization")) {
    return withToken(defaultUser.accessToken, (r) => exports.default.fetch(r))(request);
  }
  return exports.default.fetch(request);
};

function headersFor(method: string, name?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    // The SDK checks these headers against the body. Mcp-Name mirrors the
    // tool or prompt name, or the resource URI.
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;
  return headers;
}

function bodyFor(id: number, method: string, params: Record<string, unknown>): string {
  // A test may add to _meta (step 14: declaring the Tasks extension).
  const { _meta, ...rest } = params;
  return JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...rest, _meta: { ...requestMeta, ...((_meta as Record<string, unknown>) ?? {}) } } });
}

/** Sends one request and returns the whole JSON-RPC reply, error included. */
export async function rpc<R>(
  method: string,
  params: Record<string, unknown>,
  name?: string,
  fetchMcp: McpFetch = workerFetch,
): Promise<JsonRpcReply<R>> {
  const id = nextRequestId++;
  const response = await fetchMcp(
    new Request("http://example.com/mcp", { method: "POST", headers: headersFor(method, name), body: bodyFor(id, method, params) }),
  );
  expect(response.status).toBe(200);
  const reply = parseMcpBody<R>(await response.text());
  expect(reply.id).toBe(id);
  return reply;
}

async function send<R>(method: string, params: Record<string, unknown>, name?: string): Promise<R> {
  const reply = await rpc<R>(method, params, name);
  expect(reply.error).toBeUndefined();
  return reply.result as R;
}

/** Reads a JSON-RPC reply sent either as plain JSON or as one SSE event. */
function parseMcpBody<R>(text: string): JsonRpcReply<R> {
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text) as JsonRpcReply<R>;
}

export async function callTool<T>(
  name: string,
  args: Record<string, unknown>,
  fetchMcp: McpFetch = workerFetch,
): Promise<ToolResult<T>> {
  const reply = await rpc<ToolResult<T>>("tools/call", { name, arguments: args }, name, fetchMcp);
  expect(reply.error).toBeUndefined();
  return reply.result as ToolResult<T>;
}

/**
 * Step 16: calls a destructive tool through the two-call confirmation, as a
 * client without elicitation does once the user has agreed: the first call
 * returns a confirmation_token, the second sends it back.
 */
export async function callConfirmedTool<T>(name: string, args: Record<string, unknown>, fetchMcp: McpFetch = workerFetch): Promise<ToolResult<T>> {
  const first = await callTool<{ confirmation_required?: boolean; confirmation_token?: string }>(name, args, fetchMcp);
  if (!first.structuredContent?.confirmation_required) return first as ToolResult<T>;
  return callTool<T>(name, { ...args, confirmation_token: first.structuredContent.confirmation_token }, fetchMcp);
}

/** The client capabilities of a client that can show elicitation forms. */
export const ELICITATION_META = { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };

/**
 * A tools/call from a client with elicitation, optionally retrying with
 * inputResponses and requestState. Returns the whole reply: the result may be
 * input_required, and a bad requestState is a JSON-RPC error.
 */
export function callToolWithElicitation<R>(
  name: string,
  args: Record<string, unknown>,
  retry?: { inputResponses?: Record<string, unknown>; requestState?: string },
  fetchMcp: McpFetch = workerFetch,
) {
  return rpc<R>("tools/call", { name, arguments: args, ...retry, _meta: ELICITATION_META }, name, fetchMcp);
}

export async function listTools(): Promise<ListedTool[]> {
  const result = await send<{ tools: ListedTool[] }>("tools/list", {});
  return result.tools;
}

export interface ListedResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export async function listResources(): Promise<ListedResource[]> {
  const result = await send<{ resources: ListedResource[] }>("resources/list", {});
  return result.resources;
}

export function readResource(uri: string, fetchMcp: McpFetch = workerFetch) {
  return rpc<{ contents: Array<{ uri: string; mimeType?: string; text: string; _meta?: Record<string, unknown> }> }>(
    "resources/read",
    { uri },
    uri,
    fetchMcp,
  );
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Opens a subscriptions/listen stream, the 2026-07-28 way to receive
 * notifications outside a request. Returns a function that waits for the next
 * notification with a given method.
 */
export async function openListenStream(notifications: Record<string, unknown>, fetchMcp: McpFetch = workerFetch) {
  const id = nextRequestId++;
  const controller = new AbortController();
  const response = await fetchMcp(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers: headersFor("subscriptions/listen"),
      body: bodyFor(id, "subscriptions/listen", { notifications }),
      signal: controller.signal,
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");

  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";

  async function next(method: string, timeoutMs = 5_000): Promise<JsonRpcNotification> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // Each SSE event ends with a blank line; look for a complete one.
      let end: number;
      while ((end = buffered.indexOf("\n\n")) !== -1) {
        const event = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const data = event.split("\n").find((line) => line.startsWith("data: "));
        if (!data) continue;
        const message = JSON.parse(data.slice("data: ".length)) as JsonRpcNotification;
        if (message.method === method) return message;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`No ${method} notification within ${timeoutMs} ms`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`No ${method} notification within ${timeoutMs} ms`)), remaining)),
      ]);
      if (chunk.done) throw new Error(`The listen stream closed before ${method} arrived`);
      buffered += chunk.value;
    }
  }

  async function close(): Promise<void> {
    await reader.cancel().catch(() => {});
    controller.abort();
  }

  return { next, close };
}

// ---------------------------------------------------------------------------
// Skills over MCP (step 10)

export interface ListedSkill {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: Array<{ uri: string; digest: string; size: number }> | "dynamic";
}

export function listSkills(fetchMcp: McpFetch = workerFetch) {
  return rpc<{ skills: ListedSkill[]; cacheScope: string; ttlMs: number }>("skills/list", {}, undefined, fetchMcp);
}

export function getSkill(uri: string, fetchMcp: McpFetch = workerFetch) {
  return rpc<{ skill: ListedSkill; cacheScope: string; ttlMs: number }>("skills/get", { uri }, uri, fetchMcp);
}

// ---------------------------------------------------------------------------
// MCP Tasks (step 14): the client declares the extension on each request.

export const TASKS_META = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };

/** tools/call from a client that supports Tasks: the reply may be a task handle. */
export function callToolAsTaskClient<R>(name: string, args: Record<string, unknown>, fetchMcp: McpFetch = workerFetch) {
  return rpc<R>("tools/call", { name, arguments: args, _meta: TASKS_META }, name, fetchMcp);
}

/** tasks/get, tasks/update or tasks/cancel. Mcp-Name carries the task id, as the extension requires. */
export function taskRpc<R>(method: "tasks/get" | "tasks/update" | "tasks/cancel", params: { taskId: string } & Record<string, unknown>, fetchMcp: McpFetch = workerFetch, tasks = true) {
  return rpc<R>(method, tasks ? { ...params, _meta: TASKS_META } : params, params.taskId, fetchMcp);
}
