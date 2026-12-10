Live MCP URL: https://learn-mcp-step-02.awaismudasir10.workers.dev/mcp

# Step 02 notes: Designing good tools

A notes toolset for Stockroom's sales reps, built on the Step 01 server. It has four tools: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes are stored in Workers KV through the `NOTES` binding (namespace `learn-mcp-step-02-notes`). Each tool has:

- a clear title and description
- tight Zod 4 input and output schemas, with error messages that say what to do
- correct annotations (`delete_note` is destructive and idempotent; `list_notes` and `get_note` are read-only)
- structured content beside a short text summary
- recoverable `isError` results instead of thrown errors

`TOOL-DESIGN.md` compares the good tools with a deliberately bad one (`src/tools/bad/get-bad.ts`, which is never registered).

## Run it locally

From `step-02-tool-design/`:

```powershell
npm install
npm run dev
```

The server listens on `http://localhost:8787/mcp`. Every other path returns 404.

To call it from the command line with the MCP Inspector:

```powershell
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --protocol-era modern --method tools/list
```

## Test it

```powershell
npm run typecheck
npm test
```

There are 13 tests in three files:

- `test/stateless.test.ts`: makes 20 create calls at the same time and reads them back, deletes a note and then gets "not found", and checks a malformed ID and the 404 for other paths.
- `test/tool-contract.test.ts`: checks that there are exactly four tools, with titles, descriptions, output schemas and the expected annotations, and that every result has structured content and a short text.
- `test/errors.test.ts`: checks the validation messages, a missing note, a bad cursor, and a corrupt KV value, which returns a clear "try again" error rather than a `SyntaxError`.

## Deploy it

```powershell
npm run deploy
```

The server deploys as the `learn-mcp-step-02` Worker, so Step 01 stays live beside it.

## Screenshots

- `claude.png`: Claude (10 Dec 2026) saving a "Client call - Lahore Mart" note with `create_note`, then listing every note with `list_notes`.
- `chatgpt.png`: ChatGPT (10 Dec 2026) listing the notes with `list_notes`, then opening the Lahore Mart note with `get_note`.
- `inspector-*.png` and `cloudflare-*.png`: the MCP Inspector calls, and the Worker and KV namespace in the Cloudflare dashboard.

The Inspector and Cloudflare screenshots were taken on 27 Nov 2026, from my first deploy of this step. That version had slightly different tool titles ("Save a new note"), a customer field and UUID note IDs. The code here was rebuilt and redeployed on 8 Dec 2026; the Claude and ChatGPT screenshots show that version.

ChatGPT at first kept its old copy of the tools, which expected UUID note IDs, so `get_note` refused the new `n_…` IDs. Refreshing the plugin's tools (Plugin settings, Refresh tools) fixed it.

## Reflection

- What I learned: The model never reads my code, so a tool's name, description and schema are its whole interface; annotations like destructiveHint let the host ask before deleting, and notes must live in Workers KV because many copies of the Worker answer calls.
- What was hard and how I got past it: Creating the KV namespace and wiring the NOTES binding into the wrangler config was new to me; I ran the wrangler command inside step-02-tool-design and checked the config before deploying.
- What I will learn next on my own: I will read book sections 17.2 (how the model picks a tool) and 17.3 (errors that say what to do next) so I can write better descriptions and recoverable errors in later steps.
