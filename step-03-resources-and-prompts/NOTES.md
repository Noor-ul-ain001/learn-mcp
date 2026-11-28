# Step 03 Notes: Resources and Prompts

**Live MCP URL:** https://learn-mcp-step-03.awaismudasir10.workers.dev/mcp

The step 2 notes server, now reachable three ways: the four notes **tools**, each note as a **resource** (`note://{id}`), and one **prompt**, `summarize_notes`. Notes also gained optional **tags**, and `list_notes` can filter by tag.

## The three MCP primitives, and who controls each

| Primitive | Who decides to use it | In this server |
| --- | --- | --- |
| **Tool** | The **model**, while it answers | `list_notes`, `get_note`, `create_note`, `delete_note` |
| **Resource** | The **app or the person**, who attaches it to the chat | `note://{id}`: one note as plain text |
| **Prompt** | The **person**, who picks it from a menu | `summarize_notes` (optional `tag`) |

## What was added

- **Resource template `note://{id}`.** `resources/list` lists each note (its title, customer and tags), and `resources/read` returns the note's full text. Reading a note that doesn't exist returns a "Resource not found" error.
- **List-changed notification.** `create_note` and `delete_note` call `handler.notify.resourcesChanged()`. The server is stateless, so the notification only reaches clients that keep an open `subscriptions/listen` stream to the same handler. A client without one simply calls `resources/list` again when it needs a fresh list. That is fine for this step, because nothing breaks if the notification is missed.
- **Prompt `summarize_notes`.** Its message tells the model to call `list_notes` (with the tag, following `nextCursor`), read each note with `get_note` or its `note://` resource, group the summary by customer, list follow-ups and end with the three most urgent actions.
- **Tags.** `create_note` takes up to 5 tags (lower-cased, letters, numbers and dashes), stored in KV metadata so `list_notes` can filter without reading every note.

## Why MCP prompts are rarely used, and how skills (step 10) differ

Prompts depend on the client showing them in a menu. Many clients show them poorly or not at all, and the person has to know a prompt exists and pick it by hand, so most servers don't bother. A **skill served over MCP** (step 10) is different:

- **Who picks it:** the **model** loads a skill when the task matches its description. Nobody has to find it in a menu.
- **When it loads:** only its short description sits in context at first. The full instructions load when they're needed, so many skills cost little context.
- **Why it works better across clients:** a skill is served as a resource (`skill://`), which every client can read, instead of relying on each client's own prompt UI.

## Tool, resource or prompt? Review of every feature

| Feature | Is | Why | Move? |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model needs to search and filter while it works | Stays |
| `get_note` | Tool | The model reads a note when the conversation needs it | Stays, even though the resource gives the same text, because not every client supports resources yet |
| `create_note` | Tool | It changes data, and only tools may have side effects | Stays |
| `delete_note` | Tool (destructive) | Changes data and can't be undone | Stays |
| `note://{id}` | Resource | Fixed-address data a person chooses to attach as context | Stays |
| `summarize_notes` | Prompt | A ready-made request a manager picks on purpose | Better as a skill in step 10, so the model can use it without being asked |

## Run, test and deploy

```bash
cd step-03-resources-and-prompts
npm install --legacy-peer-deps
npm run dev
npm test        # 7 tests
npm run deploy
```

Uses the same `NOTES` KV namespace as step 2.

## Tests

1. The four tools are listed with the right annotations.
2. Create, read, list and delete a note, then reading it again gives a clear error.
3. Deleting a missing note gives a clear error.
4. Notes are listed as `note://{id}` resources and read back; a missing one is "not found".
5. `list_notes` filters by tag.
6. `summarize_notes` is listed, with and without a tag.
7. An empty title is rejected.

## Screenshots

- `claude.png`: Claude saving a tagged note ("Used step3: Save a new note")
- `claude-attached-note.png`: Claude reading a note attached to the chat
- `inspector-connected.png`: the Inspector connected, with Tools, Prompts and Resources tabs
- `inspector-list-notes.png`, `inspector-get-note.png`: tools in the Inspector
- `inspector-resource-read.png`: reading the `note://` resource
- `inspector-protocol-resources-read.png`: the `resources/read` messages in the protocol log
- To add: `summarize_notes` run from the prompt menu, and `chatgpt.png`
