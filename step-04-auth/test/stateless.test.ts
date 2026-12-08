import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool } from "./mcp-client";

interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
}

describe("stateless notes server", () => {
  it("handles 20 concurrent create_note calls, each with its own note", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Order note ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same isolate.
    const created = await Promise.all(
      titles.map((title) => callTool<Note>("create_note", { title, body: `Body of ${title}` })),
    );

    created.forEach((result, i) => {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.title).toBe(titles[i]);
      expect(result.structuredContent?.body).toBe(`Body of ${titles[i]}`);
    });
    const ids = created.map((r) => r.structuredContent?.id);
    expect(new Set(ids).size).toBe(titles.length);

    // Read them all back at once: the notes came from KV, not from memory.
    const read = await Promise.all(ids.map((id) => callTool<Note>("get_note", { id })));
    read.forEach((result, i) => {
      expect(result.structuredContent?.title).toBe(titles[i]);
    });

    const list = await callTool<{ notes: Note[]; nextCursor: string | null }>("list_notes", { limit: 50 });
    expect(list.structuredContent?.notes.map((n) => n.id).sort()).toEqual([...ids].sort());
  });

  it("deletes a note, then reports it as not found", async () => {
    const created = await callTool<Note>("create_note", { title: "Temporary", body: "Delete me" });
    const id = created.structuredContent?.id;

    const deleted = await callTool<{ id: string; deleted: true }>("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    const after = await callTool<Note>("get_note", { id });
    expect(after.isError).toBe(true);
    expect(after.content[0]?.text).toContain("list_notes");
  });

  it("rejects a malformed note ID before touching KV", async () => {
    const result = await callTool<Note>("get_note", { id: "not-a-note-id" });
    expect(result.isError).toBe(true);
  });

  it("returns 404 outside /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
