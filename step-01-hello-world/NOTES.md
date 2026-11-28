# Step 01 Notes: Hello World MCP Server

**Live MCP URL:** https://learn-mcp-step-01.awaismudasir10.workers.dev/mcp

A minimal, stateless remote MCP server on Cloudflare Workers (Streamable HTTP, MCP spec 2026-07-28), built with Cloudflare's `createMcpHandler` and MCP SDK v2.

## Tools

| Tool | Input | What it returns |
| --- | --- | --- |
| `greet` | `name` (required string) | `👋 Hello, <name>! Welcome to Noor's MCP server. 🌸` |
| `get_time` | `timezone` (optional IANA name, default UTC) | The current date and time in that timezone, or a clear error for an invalid timezone |

## Files

- `src/index.ts`: the server. The handler is created once; its factory builds a fresh `McpServer` and registers the tools on every request.
- `wrangler.jsonc`: Worker name `learn-mcp-step-01`, entry point and compatibility date.
- `package.json`: dependencies and the `dev`, `test`, `typecheck` and `deploy` scripts.
- `tsconfig.json`: strict TypeScript, type-check only (Wrangler bundles the code).
- `vitest.config.ts` and `test/stateless.test.ts`: tests that run inside the Workers runtime.

## Run, test and deploy

```bash
cd step-01-hello-world
npm install --legacy-peer-deps   # plain npm install hit an npm peer-dependency bug
npm run dev                      # local server at http://localhost:8787/mcp
npm test                         # 3 tests
npm run typecheck
npm run deploy                   # publishes to *.workers.dev
```

Inspect it with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --transport http --server-url https://learn-mcp-step-01.awaismudasir10.workers.dev/mcp
```

## Tests

1. `greet` returns the English welcome message.
2. 20 concurrent `greet` calls with different names each get their own name back, which proves the server keeps no state between requests.
3. `get_time` with an invalid timezone returns `isError` and a clear message.

**Why the server is built inside the factory:** if one `McpServer` were created at module level, every request (and every user) would share the same object, so state from one call could leak into another. Building a new server per request keeps each call isolated, so any copy of the Worker can answer any request.

## Screenshots

- `claude.png`: Claude calling `greet` (and `get_time`)
- `claude-bad-timezone.png`: Claude getting the clear error for `Mars/Olympus`
- `chatgpt.png`: ChatGPT calling `greet`
- `chatgpt-time.png`: ChatGPT calling `get_time`
- `inspector-connected.png`, `inspector-greet.png`: the MCP Inspector connected and running `greet`
