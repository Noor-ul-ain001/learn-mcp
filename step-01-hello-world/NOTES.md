# Step 01 Notes: Hello World MCP Server

**Live MCP URL:** https://learn-mcp-step-01.awaismudasir10.workers.dev/mcp

In this step I built my first remote MCP server. It is small and stateless, it runs on Cloudflare Workers over Streamable HTTP and follows the 2026-07-28 MCP spec, and I built it with Cloudflare's `createMcpHandler` and MCP SDK v2.

## My tools

| Tool | Input | What it returns |
| --- | --- | --- |
| `greet` | `name` (a required string) | `👋 Hello, <name>! Welcome to Noor's MCP server. 🌸` |
| `get_time` | `timezone` (an optional IANA name, UTC by default) | The current date and time in that timezone, or a clear error if the timezone is not valid |

## How the files fit together

My server lives in `src/index.ts`. I create the handler once, and its factory builds a fresh `McpServer` and registers the tools on every request. `wrangler.jsonc` names the Worker `learn-mcp-step-01` and sets the entry point and compatibility date. `package.json` holds the dependencies and my `dev`, `test`, `typecheck` and `deploy` scripts. `tsconfig.json` keeps TypeScript strict and only type checks, because Wrangler does the bundling. Finally, `vitest.config.ts` and `test/stateless.test.ts` run my tests inside the Workers runtime.

## How I run, test and deploy it

```bash
cd step-01-hello-world
npm install --legacy-peer-deps   # plain npm install hit an npm peer-dependency bug
npm run dev                      # local server at http://localhost:8787/mcp
npm test                         # 3 tests
npm run typecheck
npm run deploy                   # publishes to *.workers.dev
```

I also checked it with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --transport http --server-url https://learn-mcp-step-01.awaismudasir10.workers.dev/mcp
```

## What my tests prove

1. `greet` returns the English welcome message.
2. When I fire 20 `greet` calls at once with different names, each one gets its own name back. This shows the server keeps no state between requests.
3. `get_time` with a timezone that does not exist returns `isError` with a clear message.

## Why I build the server inside the factory

If I created one `McpServer` at module level, every request and every user would share that one object, and state from one call could leak into the next. Building a new server for each request keeps every call separate, so any copy of the Worker can answer any request.

## My screenshots

`claude.png` shows Claude calling `greet` and `get_time`, and `claude-bad-timezone.png` shows Claude getting the clear error for `Mars/Olympus`. `chatgpt.png` shows ChatGPT calling `greet`, and `chatgpt-time.png` shows it calling `get_time`. `inspector-connected.png` and `inspector-greet.png` show the MCP Inspector connected and running `greet`.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
