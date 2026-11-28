# Step 02 Notes: Designing Good Tools

**Live MCP URL:** https://learn-mcp-step-02.awaismudasir10.workers.dev/mcp

The step 1 server refactored into an account-notes toolset for Stockroom's sales reps. Notes live in a Workers KV namespace bound as `NOTES`, never in the Worker's memory.

## Tools

| Tool | Title (what Claude shows) | Input | Annotations |
| --- | --- | --- | --- |
| `list_notes` | List account notes | `limit` (1-50, default 20), optional `cursor` | `readOnlyHint` |
| `get_note` | Read one note | `id` (UUID) | `readOnlyHint` |
| `create_note` | Save a new note | `title` (1-120), `body` (1-2000), optional `customer` (1-100) | not read-only, not destructive |
| `delete_note` | Delete a note | `id` (UUID) | `destructiveHint`, `idempotentHint` |

Every tool returns a short text summary plus `structuredContent` that matches its `outputSchema`. A missing note returns `isError` with a message that tells the model what to do next ("Call list_notes to see the ids that exist") instead of throwing.

## Why KV and not memory

A Worker can run as many copies at once, and any copy can be stopped at any time. Notes kept in memory would exist in only one copy, so the next request could land on another copy and not see them, and they would vanish when that copy stopped. KV is shared by every copy and keeps the data.

## Files

- `src/index.ts`: the four notes tools.
- `src/bad-tool.ts`: a deliberately badly designed tool (`do_it`), not registered.
- `TOOL-DESIGN.md`: the bad vs good comparison.
- `wrangler.jsonc`: Worker `learn-mcp-step-02` with the `NOTES` KV binding.
- `test/notes.test.ts`: 4 tests in the Workers runtime.

## Run, test and deploy

```bash
cd step-02-tool-design
npx wrangler kv namespace create NOTES   # once; put the id in wrangler.jsonc
npm install --legacy-peer-deps
npm run dev
npm test
npm run deploy
npx wrangler kv key list --binding NOTES --remote   # see the saved notes
```

## Tests

1. All four tools are listed with the right annotations.
2. Create, read, list and delete a note end to end, then reading it again returns a clear error.
3. Deleting a note that doesn't exist returns a clear error.
4. An empty title is rejected.

## Tool-selection prompts (Claude)

| Prompt | Expected tool |
| --- | --- |
| Note that I called Ali at Karachi Foods, he wants a price list on Friday. | `create_note` |
| What notes do I have? | `list_notes` |
| What did I write about Karachi Foods? | `list_notes` then `get_note` |
| Add a note for Lahore Traders: payment is due next Monday. | `create_note` |
| Delete the Lahore Traders note. | `list_notes` then `delete_note` |

Claude picked the right tool for every prompt.

## Screenshots

- `claude.png`: Claude calling `create_note` ("Used step2: Save a new note")
- `claude-list-and-read.png`, `claude-read-full.png`, `claude-delete.png`, `claude-five-prompts.png`: list, read, delete and the five prompts in Claude
- `cloudflare-kv-note.png`: the saved note in the NOTES KV namespace
- `cloudflare-worker.png`, `cloudflare-worker-metrics.png`: the deployed Worker with its KV binding
- `inspector-*.png`: the MCP Inspector running all four tools (create, list, get, delete)
- `chatgpt.png`: ChatGPT calling `create_note` through the connector (to add)
