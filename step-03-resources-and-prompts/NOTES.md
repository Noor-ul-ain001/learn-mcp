# Step 03 Notes: Resources and Prompts

**Live MCP URL:** https://learn-mcp-step-03.awaismudasir10.workers.dev/mcp

In this step my step 2 notes server became reachable in three ways: through the four notes **tools**, through each note as a **resource** (`note://{id}`), and through one **prompt**, `summarize_notes`. I also gave notes optional **tags**, and `list_notes` can now filter by tag.

## The three MCP primitives, and who controls each

| Primitive | Who decides to use it | In my server |
| --- | --- | --- |
| **Tool** | The **model**, while it answers | `list_notes`, `get_note`, `create_note`, `delete_note` |
| **Resource** | The **app or the person**, who attaches it to the chat | `note://{id}`, one note as plain text |
| **Prompt** | The **person**, who picks it from a menu | `summarize_notes` (optional `tag`) |

## What I added

**A resource template, `note://{id}`.** `resources/list` lists each note with its title, customer and tags, and `resources/read` returns the full text. If someone reads a note that does not exist, they get a "Resource not found" error.

**A list changed notification.** `create_note` and `delete_note` call `handler.notify.resourcesChanged()`. My server is stateless, so the notification only reaches clients that keep a `subscriptions/listen` stream open to the same handler. A client without one just calls `resources/list` again when it needs a fresh list. That is fine here, because nothing breaks if a notification is missed.

**The `summarize_notes` prompt.** Its message tells the model to call `list_notes` (with the tag, following `nextCursor`), read each note with `get_note` or its `note://` resource, group the summary by customer, list follow ups and finish with the three most urgent actions.

**Tags.** `create_note` accepts up to 5 tags, lower cased and made of letters, numbers and hyphens. I store them in KV metadata so `list_notes` can filter without reading every note.

## Why MCP prompts are rarely used, and how skills differ

A prompt only works if the client shows it in a menu. Many clients show prompts poorly or not at all, and the person has to know the prompt exists and pick it by hand, so most servers skip them. A skill served over MCP (which I build in step 10) works differently. The model loads a skill by itself when the task matches its description, so nobody has to find it in a menu. Only the short description sits in context at first and the full instructions load when needed, so many skills cost little context. And because a skill is served as a resource (`skill://`), every client can read it, instead of depending on each client's own prompt screen.

## Tool, resource or prompt? My review of every feature

| Feature | Is | Why | Move? |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model needs to search and filter while it works | Stays |
| `get_note` | Tool | The model reads a note when the conversation needs it | Stays, even though the resource gives the same text, because not every client supports resources yet |
| `create_note` | Tool | It changes data, and only tools may have side effects | Stays |
| `delete_note` | Tool (destructive) | It changes data and cannot be undone | Stays |
| `note://{id}` | Resource | Data at a fixed address that a person chooses to attach | Stays |
| `summarize_notes` | Prompt | A ready made request a manager picks on purpose | Better as a skill in step 10, so the model can use it without being asked |

## How I run, test and deploy it

```bash
cd step-03-resources-and-prompts
npm install --legacy-peer-deps
npm run dev
npm test        # 7 tests
npm run deploy
```

This step uses the same `NOTES` KV namespace as step 2.

## What my tests prove

1. The four tools are listed with the right annotations.
2. I can create, read, list and delete a note, and reading it again afterwards gives a clear error.
3. Deleting a missing note gives a clear error.
4. Notes are listed as `note://{id}` resources and can be read back, and a missing one is "not found".
5. `list_notes` filters by tag.
6. `summarize_notes` is listed, both with and without a tag.
7. An empty title is rejected.

## My screenshots

`claude.png` shows Claude saving a tagged note ("Used step3: Save a new note"), and `claude-attached-note.png` shows Claude reading a note I attached to the chat. `inspector-connected.png` shows the Inspector connected, with its Tools, Prompts and Resources tabs. `inspector-list-notes.png` and `inspector-get-note.png` show the tools, `inspector-resource-read.png` shows reading the `note://` resource, and `inspector-protocol-resources-read.png` shows the `resources/read` messages in the protocol log. I still need to add a screenshot of `summarize_notes` run from the prompt menu, and `chatgpt.png`.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
