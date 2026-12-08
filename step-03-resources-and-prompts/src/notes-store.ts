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

// A tag is a short lowercase label such as "karachi-foods" or "follow-up",
// so the same customer or topic is always spelled the same way.
export const tagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "A tag is empty. Tags are 1 to 30 characters, for example karachi-foods.")
  .max(30, "A tag is too long. Keep each tag to 30 characters or fewer.")
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "A tag may use only lowercase letters, numbers and single hyphens, for example karachi-foods or follow-up.",
  );

export const noteSchema = z.object({
  id: z.string().describe("The note's ID."),
  title: z.string().describe("The note's title."),
  body: z.string().describe("The note's text."),
  // Notes saved before tags existed have none, so an empty list is the default.
  tags: z.array(z.string()).default([]).describe("The note's tags, for example [\"karachi-foods\"]. May be empty."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp in UTC."),
});
export type Note = z.infer<typeof noteSchema>;

export const noteSummarySchema = noteSchema.pick({ id: true, title: true, tags: true, createdAt: true });
export type NoteSummary = z.infer<typeof noteSummarySchema>;

// Title, tags and creation time are also kept as KV metadata, so list_notes
// can show them without reading every note's value. (KV metadata is limited to
// 1,024 bytes, which the title and tag limits keep us well under.)
type NoteMetadata = Pick<Note, "title" | "createdAt"> & { tags?: string[] };

const KEY_PREFIX = "note:";
const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

function newNoteId(now: Date): string {
  const time = now.getTime().toString(36).padStart(9, "0");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return `n_${time}_${random}`;
}

export async function createNote(kv: KVNamespace, title: string, body: string, tags: string[] = []): Promise<Note> {
  const now = new Date();
  const note: Note = { id: newNoteId(now), title, body, tags, createdAt: now.toISOString() };
  const metadata: NoteMetadata = { title: note.title, tags: note.tags, createdAt: note.createdAt };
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
    tags: key.metadata?.tags ?? [],
    createdAt: key.metadata?.createdAt ?? "",
  }));
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
