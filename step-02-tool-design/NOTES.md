# Step 02 Notes: Designing Good Tools

**Live MCP URL:** https://learn-mcp-step-02.awaismudasir10.workers.dev/mcp

In this step I turned my step 1 server into a set of account notes tools for Stockroom's sales reps. The notes are kept in a Workers KV namespace bound as `NOTES`, never in the Worker's memory.

## My tools

| Tool | Title (what Claude shows) | Input | Annotations |
| --- | --- | --- | --- |
| `list_notes` | List account notes | `limit` (1 to 50, default 20), optional `cursor` | `readOnlyHint` |
| `get_note` | Read one note | `id` (UUID) | `readOnlyHint` |
| `create_note` | Save a new note | `title` (1 to 120), `body` (1 to 2000), optional `customer` (1 to 100) | not read only, not destructive |
| `delete_note` | Delete a note | `id` (UUID) | `destructiveHint`, `idempotentHint` |

Every tool returns a short text summary together with `structuredContent` that matches its `outputSchema`. When a note is missing, I return `isError` with a message that tells the model what to do next ("Call list_notes to see the ids that exist") instead of throwing an error.

## Why I used KV and not memory

A Worker can run as many copies at the same time, and any copy can be stopped whenever Cloudflare decides. If I kept notes in memory they would live in only one copy, so the next request could land on a different copy and not see them, and they would disappear when that copy stopped. KV is shared by every copy and keeps the data safe.

## How the files fit together

`src/index.ts` holds the four notes tools. `src/bad-tool.ts` is a tool I designed badly on purpose (`do_it`) and never registered, and `TOOL-DESIGN.md` compares it with the good design. `wrangler.jsonc` sets up the Worker `learn-mcp-step-02` with its `NOTES` KV binding, and `test/notes.test.ts` holds my 4 tests, which run in the Workers runtime.

## How I run, test and deploy it

```bash
cd step-02-tool-design
npx wrangler kv namespace create NOTES   # once; put the id in wrangler.jsonc
npm install --legacy-peer-deps
npm run dev
npm test
npm run deploy
npx wrangler kv key list --binding NOTES --remote   # see the saved notes
```

## What my tests prove

1. All four tools are listed with the right annotations.
2. I can create, read, list and delete a note end to end, and reading it again afterwards returns a clear error.
3. Deleting a note that does not exist returns a clear error.
4. An empty title is rejected.

## How Claude chose tools for my prompts

| Prompt | Expected tool |
| --- | --- |
| Note that I called Ali at Karachi Foods, he wants a price list on Friday. | `create_note` |
| What notes do I have? | `list_notes` |
| What did I write about Karachi Foods? | `list_notes` then `get_note` |
| Add a note for Lahore Traders: payment is due next Monday. | `create_note` |
| Delete the Lahore Traders note. | `list_notes` then `delete_note` |

Claude picked the right tool for every one of these prompts.

## My screenshots

`claude.png` shows Claude calling `create_note` ("Used step2: Save a new note"). `claude-list-and-read.png`, `claude-read-full.png`, `claude-delete.png` and `claude-five-prompts.png` show listing, reading, deleting and the five prompts in Claude. `cloudflare-kv-note.png` shows the saved note in the NOTES namespace, and `cloudflare-worker.png` and `cloudflare-worker-metrics.png` show the deployed Worker with its KV binding. The `inspector-*.png` files show the MCP Inspector running all four tools. `chatgpt.png` shows ChatGPT calling `create_note` through the connector.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
