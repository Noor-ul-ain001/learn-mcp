# Bad tool vs good tool

The same job, saving a note, designed two ways. The bad one is `do_it` in `src/bad-tool.ts` (not registered on the server). The good one is `create_note` in `src/index.ts`.

| | ❌ `do_it` (bad) | ✅ `create_note` (good) |
| --- | --- | --- |
| **Name** | `do_it`: says nothing about what it does | `create_note`: verb + object, obvious next to `list_notes`, `get_note`, `delete_note` |
| **Description** | None | Says what it does, gives an example, and says *when* to use it ("when the user asks to note, record or remember something about a customer") |
| **Input schema** | `data: any`, with no limits | `title` (1-120 chars), `body` (1-2000), optional `customer` (1-100), each with a description and an example |
| **Validation** | None, so anything is stored | Zod rejects empty or oversized input before anything is written, and the model gets a clear error it can fix |
| **Output** | `"ok"` | A short text summary plus `structuredContent` with the new note's `id`, matching an `outputSchema` |
| **Annotations** | None | `readOnlyHint: false`, `destructiveHint: false`; on `delete_note`, `destructiveHint: true` |

## Why the good version gets called correctly more often

1. **The model chooses tools by reading names and descriptions.** With `do_it` and no description, it can't tell this tool saves notes, so it either skips it or calls it for the wrong request.
2. **A tight schema tells the model exactly what to send.** `data: any` makes the model guess the shape (a string? `{text}`? `{note}`?), and every guess is stored as-is. Named, limited fields leave nothing to guess.
3. **Useful output lets the model continue.** `create_note` returns the `id`, so the model can later call `get_note` or `delete_note`. `"ok"` is a dead end.
4. **Annotations protect the user.** Claude and ChatGPT can run read-only tools freely and ask for confirmation before destructive ones like `delete_note`. With no hints, the host has to treat every tool as risky, or worse, as safe.
5. **Clear errors are recoverable.** A bad `id` gets "No note found with id … Call list_notes", so the model fixes its own mistake instead of failing.
