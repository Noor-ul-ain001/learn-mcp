Live MCP URL: https://learn-mcp-step-01.awaismudasir10.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A minimal remote MCP server on Cloudflare Workers with two tools, `greet` and `get_time`. It is served at `/mcp` over Streamable HTTP by Cloudflare's stateless `createMcpHandler` and MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0). The handler is created once at module level, and its factory (`createServer` in `src/server.ts`) builds a new `McpServer` for every request. No auth yet.

## Run it locally

From `step-01-hello-world/`:

```powershell
npm install
npm run dev
```

The server listens on `http://localhost:8787/mcp`. Every other path returns 404.

To inspect it, start the MCP Inspector in a second terminal and connect with the Streamable HTTP transport to `http://localhost:8787/mcp`, protocol era **modern** (2026-07-28):

```powershell
npx @modelcontextprotocol/inspector
```

Or from the command line:

```powershell
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --protocol-era modern --method tools/list
```

## Test it

```powershell
npm run typecheck
npm test
```

- `typecheck` regenerates `worker-configuration.d.ts` with `wrangler types`, then type-checks `src/` and `test/`.
- `test` runs Vitest inside the Workers runtime. `test/stateless.test.ts` sends 20 concurrent `greet` calls with different names and checks that each reply has its own name, and that paths other than `/mcp` return 404.

## Deploy it

```powershell
npx wrangler whoami
npm run deploy
```

Run `npx wrangler login` first if `whoami` says you are not logged in. The Worker deploys as `learn-mcp-step-01` to `*.workers.dev`; the MCP URL is that address plus `/mcp`.

## Connect it

- **Claude:** Customize → Connectors → + Add → Add custom connector, paste the URL above, sign-in method **No sign-in**.
- **ChatGPT (web):** chatgpt.com/plugins → + → Add custom MCP server, Server URL above, **No authentication**, then use it in a chat with `@`.

## Reflection

- 
- 
- 
