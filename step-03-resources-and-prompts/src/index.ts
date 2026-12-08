import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

// Created once, when the isolate starts. The handler holds no request data:
// it only knows the route and the factory, and calls createServer() afresh
// for every request it serves.
//
// The handler also owns the change-event bus behind subscriptions/listen, and
// mcpHandler.notify publishes on it. The factory only runs when a request
// arrives, after mcpHandler exists, so passing mcpHandler.notify in is safe.
// The bus lives in this isolate's memory and holds only open listen streams,
// never notes: a create on another isolate does not reach a stream held here.
const mcpHandler = createMcpHandler(() => createServer(mcpHandler.notify), { route: MCP_ROUTE });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== MCP_ROUTE) {
      return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
    }
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
