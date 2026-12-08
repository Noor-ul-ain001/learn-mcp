import { z } from "zod";

/**
 * Notes are stored in Workers KV, never in the Worker's memory.
 *
 * Cloudflare runs many copies (isolates) of this Worker in many places, and
 * any copy may answer the next call. A note kept in one copy's memory would be
 * missing when another copy answers, and lost whenever a copy is recycled.
 * KV is readable from every copy. It is eventually consistent: a change can
 * take up to a minute to reach other locations, which is fine for notes.
 */

// Note IDs are "n_" + the creation time in base 36 + 8 random hex characters,
// so KV (which lists keys in sorted order) lists notes oldest first.
export const noteIdSchema = z
  .string({ error: "id is required. Pass a note ID from list_notes or create_note." })
  .regex(
    /^n_[0-9a-z]{9}_[0-9a-f]{8}$/,
    "That is not a note ID. Note IDs look like n_0mxea2a96_003daca0: use list_notes to find the right one.",
  )
  .describe("The note's ID, as returned by create_note or list_notes, for example n_0mxea2a96_003daca0.");

export const noteSchema = z.object({
  id: z.string().describe("The note's ID."),
  title: z.string().describe("The note's title."),
  body: z.string().describe("The note's text."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp in UTC."),
});
export type Note = z.infer<typeof noteSchema>;

export const noteSummarySchema = noteSchema.pick({ id: true, title: true, createdAt: true });
export type NoteSummary = z.infer<typeof noteSummarySchema>;

// Title and creation time are also kept as KV metadata, so list_notes can
// show them without reading every note's value.
type NoteMetadata = Pick<Note, "title" | "createdAt">;

const KEY_PREFIX = "note:";
const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

function newNoteId(now: Date): string {
  const time = now.getTime().toString(36).padStart(9, "0");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return `n_${time}_${random}`;
}

export async function createNote(kv: KVNamespace, title: string, body: string): Promise<Note> {
  const now = new Date();
  const note: Note = { id: newNoteId(now), title, body, createdAt: now.toISOString() };
  const metadata: NoteMetadata = { title: note.title, createdAt: note.createdAt };
  await kv.put(keyFor(note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const stored = await kv.get(keyFor(id), "json");
  return stored === null ? null : noteSchema.parse(stored);
}

/** Deletes a note. Returns false if there was no note with that ID. */
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const key = keyFor(id);
  if ((await kv.get(key)) === null) return false;
  await kv.delete(key);
  return true;
}

export async function listNotes(
  kv: KVNamespace,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await kv.list<NoteMetadata>({ prefix: KEY_PREFIX, limit, cursor: cursor ?? null });
  const notes = page.keys.map((key) => ({
    id: key.name.slice(KEY_PREFIX.length),
    title: key.metadata?.title ?? "(untitled)",
    createdAt: key.metadata?.createdAt ?? "",
  }));
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
