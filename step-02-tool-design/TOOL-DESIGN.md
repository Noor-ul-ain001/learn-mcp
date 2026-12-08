# Bad tool design vs good tool design: `get` vs `get_note`

The model never sees our code. Before it calls a tool, all it has is what `tools/list` returns: a name, a title, a description, an input schema, an output schema and annotations. So those fields *are* the tool, as far as the model is concerned. This page compares two versions of the same tool, reading one note from Workers KV.

- **Bad:** [`src/tools/bad/get-bad.ts`](src/tools/bad/get-bad.ts), never registered, kept only for this comparison.
- **Good:** [`src/tools/get-note.ts`](src/tools/get-note.ts), the one the server offers.

## What the model sees

**Bad** (`get`):

```json
{
  "name": "get",
  "inputSchema": {
    "type": "object",
    "properties": { "q": { "type": "string" } },
    "required": ["q"]
  }
}
```

**Good** (`get_note`, shortened):

```json
{
  "name": "get_note",
  "title": "Get a note",
  "description": "Read one note in full (ID, title, text and creation time) by its ID. If you don't know the ID, use list_notes to find it first.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "id": {
        "type": "string",
        "pattern": "^n_[0-9a-z]{9}_[0-9a-f]{8}$",
        "description": "The note's ID, as returned by create_note or list_notes, for example n_0mxea2a96_003daca0."
      }
    },
    "required": ["id"]
  },
  "outputSchema": { "...": "id, title, body, createdAt" },
  "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
}
```

## Side by side

| | Bad: `get` | Good: `get_note` | Why it matters |
| --- | --- | --- | --- |
| **Name** | `get` | `get_note` | "get" could mean anything: a note, the time, a file. With several servers connected, the model has to guess which `get` to use, or calls it for things it can't do. |
| **Description** | None | Says what it returns and when to use `list_notes` instead | The description is the main thing the model reads to choose a tool. With none, it chooses from the name alone. |
| **Input** | `q`: any string, no description | `id`: a described ID with a fixed format and an example | The model has to guess what `q` is: a search phrase, a title, a key? It will often pass "the note about Ali", which can never match. `id` tells it exactly what to send and where to get it. |
| **Validation** | None: `q` is used as a raw KV key | The ID must match the format before KV is touched | A loose input is a bug and a security hole: `get` would read *any* key in the namespace, not just notes. |
| **Not found** | Throws `"not found"` | Returns `isError` with "Use list_notes to see the valid IDs." | A thrown error is a dead end. A returned error tells the model its next step, so it recovers on its own instead of giving up or guessing again. |
| **Result** | The raw stored JSON as text | A short summary plus `structuredContent` that matches `outputSchema` | The model and the host can rely on the shape of the answer, and the user sees readable text. |
| **Annotations** | None | `readOnlyHint: true`, `destructiveHint: false` | With no hints the host must assume the worst, so it asks the user before every call. The good tool can be approved once, because it says it changes nothing. |

## Why the good version gets called correctly more often

A model calls a tool correctly when it can answer three questions from `tools/list` alone: *Is this the right tool? What do I pass? What do I do if it fails?*

1. **Choosing the tool.** For "what did I write about Ali's order?", the good descriptions point the model to `list_notes` to find the ID, then `get_note` to read it. The bad tool gives it a name and nothing else, so it either skips the tool or calls `get` with the question itself.
2. **Filling in the arguments.** `id` has a description, a pattern and an example, and the description says where IDs come from. `q` has none of these, so the model's first call is usually a guess. When a guess is rejected, the good tool's error says what an ID looks like.
3. **Recovering from a mistake.** When the good tool can't find a note, its error names the next tool to call, so the model can fix the problem in the same turn. The bad tool throws, and the model can only apologise or try random values.
4. **Getting called at all.** Without `readOnlyHint`, hosts treat a tool as one that may change data. ChatGPT asks for confirmation before every such call, and some users will deny it. The good tool says it only reads, so it can run without stopping the user.

Every rule the good version follows costs a few words in the schema, and each one removes a whole kind of wrong call. That's the trade the [build-mcp-server skill's tool-design guide](../.claude/skills/build-mcp-server/references/tool-design.md) describes: tool schemas and descriptions are prompts, and loose ones cause most MCP integration bugs.

## Try it yourself (optional)

This is reasoning, not a measurement. To see it, register the bad tool next to the good ones for a while (add `registerBadGet(server)` in `src/server.ts`), run `npm run dev`, connect the server and ask "What did I write about Ali?". Watch which tool the model picks and what it passes as `q`. Remove the line again afterwards: the bad tool reads any KV key, and the contract test fails while it is registered, on purpose.
