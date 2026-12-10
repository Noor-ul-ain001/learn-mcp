Live MCP URL: https://learn-mcp-step-03.awaismudasir10.workers.dev/mcp

# Step 03 notes: Resources and prompts

The step 2 notes server, now reachable all three MCP ways:

- **Tools** (the model picks): `list_notes`, `get_note`, `create_note` and `delete_note`. Notes can now carry up to 5 tags, such as `karachi-foods`.
- **Resources** (the app or user picks): every note is a resource at `note://{id}`, with the note's title, tags and text as its content.
- **Prompt** (the user picks): `summarize_notes`, with an optional `tag` argument.

`create_note` and `delete_note` send `notifications/resources/list_changed` to clients with an open `subscriptions/listen` stream.

## Run, test and deploy

From `step-03-resources-and-prompts/`:

```powershell
npm install
npm run dev
npm run typecheck
npm test
npm run deploy
```

There are 22 tests. Besides the step 2 tests, `test/resources.test.ts` covers `resources/list` and `resources/read`, unknown and malformed URIs, notes saved before tags existed, and the list-changed notification on a `subscriptions/listen` stream. `test/prompts.test.ts` covers `prompts/list` and `prompts/get`, with and without a tag.

The Worker deploys as `learn-mcp-step-03`, with its own KV namespace `learn-mcp-step-03-notes-v2`, so steps 1 and 2 stay live.

## Check it with the MCP Inspector

Use this when a client doesn't show resources or prompts yet:

```powershell
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.awaismudasir10.workers.dev/mcp --protocol-era modern --method resources/list
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.awaismudasir10.workers.dev/mcp --protocol-era modern --method prompts/get --prompt-name summarize_notes --prompt-args tag=karachi-foods
```

## Why MCP prompts are rarely used today, and how a skill differs

A prompt is a message template that the **person** picks from a menu (a slash command or the "+" menu), fills in, and sends. That design has three weaknesses:

- **Someone has to know it is there and pick it.** The model can't reach for a prompt in the middle of a task. If the user forgets it exists, it never runs.
- **Clients show prompts differently, or not at all.** Claude shows them in its menu. Other clients, ChatGPT among them, show prompts differently or not at all, so a procedure written as a prompt may simply be invisible there.
- **It is all loaded at once and only at the start.** The whole text lands in the chat the moment it is picked, whether or not every part of it is needed.

A **skill served over MCP** (step 10) packages the same kind of reusable procedure differently:

| | Prompt (`summarize_notes`) | Skill over MCP (step 10) |
|---|---|---|
| **Who picks it** | The user, from a menu | The model, when the task matches the skill's short description |
| **When it loads** | All at once, when the user picks it | In stages: the model sees only the name and description, and reads the full `skill://` resource (with `resources/read`) only when it decides it needs it |
| **Across clients** | Depends on each client's prompt menu | Works anywhere the model can read resources, and the server can serve different skills to each company |

So for a reusable procedure, a skill usually works better: the model finds it by itself, loads it only when needed, and it travels with the connector. I kept `summarize_notes` as a prompt because this step teaches the third primitive, and a summary started on purpose by the user is the kind of thing prompts are still good for.

## Tool, resource or prompt?

The rule I used: **who should decide when it happens?** If it's the model, make it a tool. If the app or the user attaches some data, make it a resource. If the user starts a procedure on purpose, make it a prompt. Anything that changes data must be a tool, because resources and prompts must have no side effects.

| Feature | Primitive | Why |
|---|---|---|
| `create_note` | Tool | It writes to KV. Only a tool may have side effects, and the model decides when the user's words mean "save this". |
| `delete_note` | Tool | It removes data and cannot be undone. As a tool it carries `destructiveHint: true`, so the host can ask before running it. |
| `list_notes` | Tool | The model calls it in the middle of a task, for example to find an ID. It takes arguments the model chooses (`limit`, `cursor`) and pages through every note. |
| `get_note` | Tool | The model fetches a note when it decides it needs one, by an ID it found with `list_notes`. |
| `note://{id}` | Resource (template) | A note is plain read-only data with a stable address. The user (or the app) attaches it as context, like a file, without the model having to call anything. |
| `resources/list` (the first 50 notes) | Part of the resource | It lets the client show a picker of notes to attach. It is not a separate feature. |
| `summarize_notes` | Prompt | It is a procedure the user starts on purpose ("summarize my notes"), with one optional argument. It changes nothing on the server. |
| List-changed notifications | None (a resource feature) | Not a primitive: they tell clients that the resource list changed, so they can list it again. |
| Tags | None (part of the data) | A field on each note, used by `create_note`, `list_notes` and `summarize_notes`. |

`get_note` and `note://{id}` return the same note on purpose. They serve two different people: the model reaches for the tool, and the user attaches the resource. Both read through `notes-store.ts`, so there is still only one place that reads notes.

### What I would move

- **`summarize_notes` → a skill in step 10.** Summarizing notes is a reusable procedure. As a skill, the model would find and load it whenever a user asks for a summary in any words, instead of the user having to know the prompt is in a menu. It is the only feature I would move.
- **Keep the four tools as tools.** Making `list_notes` or `get_note` resource-only would break clients that do not show resources yet, and the model could no longer page or fetch by itself.
- **Not moved, but worth fixing later:** `resources/list` shows only the first 50 notes. If a company had hundreds of notes, it should page with a cursor the way `list_notes` does.

## Screenshots

- `claude.png`: Claude (10 Dec 2026) saving a "Weekly stock check - Hyderabad branch" note. Its `list_notes` call right after came back empty, because Workers KV can take up to a minute to list a new key.
- `claude-followup.png`: the same chat a minute later: `list_notes` now shows the note, and Claude turns it into a to-do list.
- `chatgpt.png`: ChatGPT (10 Dec 2026) opening the same note with `get_note` and turning it into a reorder plan.
- `inspector-prompt.png`: the MCP Inspector running the `summarize_notes` prompt with `tag=stock-check`.
- `inspector-resource-read.png` and `inspector-protocol-resources-read.png`: the MCP Inspector reading a note as the resource `note://{id}`. On 10 Dec 2026 I read `note://n_0mxhbt4yk_9ebca68b` the same way on the live server, and it returned the stock-check note.
- These and the other `inspector-*.png` files (apart from `inspector-prompt.png`) were taken on 27 and 28 Nov 2026, from my first deploy of this step, which used UUID note IDs and a customer field. The code was rebuilt and redeployed on 8 Dec 2026, with tags and `n_…` note IDs.

**How the clients show resources and prompts today (10 Dec 2026):** claude.ai lists step-03 under the "+" menu's plugins only as an on/off switch, and `/` does not list `summarize_notes`, so neither a note can be attached nor the prompt run there. ChatGPT does not show MCP resources or prompts either. Both clients reach the same notes through the tools, and the MCP Inspector shows the resource and the prompt working.

## Reflection

- What I learned: An MCP server has three primitives controlled by different parties: the model picks tools, the app or user picks resources (like note://{id}), and the user picks prompts; prompts are rarely used now, and skills over MCP (step 10) do that job better.
- What was hard and how I got past it: Clients show resources and prompts differently, and some don't show them at all, so I tested them with the MCP Inspector and kept the notes tools as a second way to reach the same data.
- What I will learn next on my own: I will read field guide F8 (the protocol in detail) and book section 20.11 to understand how resources are reused later for ui:// widgets and skill:// skills.
