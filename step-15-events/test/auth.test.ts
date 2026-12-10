import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { tenantContextSchema, tenantFrom, type TenantContext } from "../src/tenant";
import { createMcpGuard } from "../src/mcp-auth";
import { signUpAndConnect } from "./auth-flow";
import { callTool, rpc, withToken, type McpFetch } from "./mcp-client";

const MCP_URL = "http://example.com/mcp";

function listToolsRequest(authorization?: string): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
      ...(authorization && { authorization }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

// A throwaway MCP server behind the same guard as /mcp, with one tool that
// returns what tenantFrom(ctx) sees. It proves the tenant context reaches handlers.
function probeServer(): McpFetch {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "probe", version: "0.0.0" });
    server.registerTool(
      "whoami",
      { description: "Returns the verified tenant context.", inputSchema: z.object({}), outputSchema: tenantContextSchema },
      async (_args, ctx) => {
        const caller = tenantFrom(ctx);
        return { content: [{ type: "text", text: JSON.stringify(caller) }], structuredContent: caller };
      },
    );
    return server;
  });
  const guard = createMcpGuard((request, authInfo) => handler.fetch(request, { authInfo }));
  return (request) => guard(request, env);
}

describe("/mcp requires a valid token", () => {
  it("answers 401 with a pointer to the protected resource metadata when there is no token", async () => {
    const response = await exports.default.fetch(listToolsRequest());
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource');
  });

  it("answers 401 for a token it did not issue", async () => {
    const response = await exports.default.fetch(listToolsRequest("Bearer not.a.real-token"));
    expect(response.status).toBe(401);
  });

  it("publishes discovery metadata that points clients at this server's sign-in", async () => {
    const resource = await exports.default.fetch(new Request("http://localhost:8787/.well-known/oauth-protected-resource"));
    expect(await resource.json()).toMatchObject({
      resource: "http://localhost:8787/mcp",
      authorization_servers: ["http://localhost:8787/api/auth"],
    });
    const server = await exports.default.fetch(
      new Request("http://localhost:8787/.well-known/oauth-authorization-server/api/auth"),
    );
    expect(await server.json()).toMatchObject({
      issuer: "http://localhost:8787/api/auth",
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("accepts the token from the OAuth flow", async () => {
    const reply = await rpc<{ tools: unknown[] }>("tools/list", {});
    expect(reply.result?.tools.length).toBe(30);
  });
});

describe("the tenant context reaches tool handlers", () => {
  it("gives the user ID, the company from the token, the current role and the tier", async () => {
    const user = await signUpAndConnect("Probe User");
    const result = await callTool<TenantContext>("whoami", {}, withToken(user.accessToken, probeServer()));
    // A new user is the admin of their own personal company, on the shared tier.
    expect(result.structuredContent).toEqual({
      userId: user.userId,
      orgId: user.orgId,
      role: "admin",
      tier: "shared",
      database: null,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it("gives every request its own request ID", async () => {
    const probe = withToken((await signUpAndConnect("Twice")).accessToken, probeServer());
    const first = await callTool<TenantContext>("whoami", {}, probe);
    const second = await callTool<TenantContext>("whoami", {}, probe);
    expect(first.structuredContent?.requestId).not.toBe(second.structuredContent?.requestId);
  });

  it("reads the role from the database on every request, so a demotion applies at once", async () => {
    const user = await signUpAndConnect("Demoted User");
    const probe = withToken(user.accessToken, probeServer());
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", user.userId).run();
    const result = await callTool<TenantContext>("whoami", {}, probe);
    expect(result.structuredContent?.role).toBe("member");
  });

  it("refuses with 403 once the user is removed from the company, even with an unexpired token", async () => {
    const user = await signUpAndConnect("Removed User");
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?').bind(user.userId).run();
    const response = await exports.default.fetch(listToolsRequest(`Bearer ${user.accessToken}`));
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("not a member of this company");
  });
});
