import { createMcpHandler } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createMcpGuard } from "../src/mcp-auth";
import { noteKeyPrefix } from "../src/notes-store";
import { createServer } from "../src/server";
import { callTool, currentUser, listResources, openListenStream, readResource, withToken } from "./mcp-client";

// The same handler and token check the Worker builds, called directly (see
// the listen tests below for why), with the signed-in user's token.
function directHandler() {
  const handler = createMcpHandler(() => createServer(handler.notify));
  const guard = createMcpGuard((request, authInfo) => handler.fetch(request, { authInfo }));
  return withToken(currentUser().accessToken, (request) => guard(request, env));
}

interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
}

describe("notes as note:// resources", () => {
  it("lists a new note as a resource and reads its text", async () => {
    const created = await callTool<Note>("create_note", {
      title: "Karachi Foods wants a price list",
      body: "Called Ali, he wants a price list on Friday.",
      tags: ["karachi-foods", "follow-up"],
    });
    const note = created.structuredContent!;
    const uri = `note://${note.id}`;

    const resources = await listResources();
    const listed = resources.find((r) => r.uri === uri);
    expect(listed).toMatchObject({ name: note.id, title: note.title, mimeType: "text/plain" });
    expect(listed?.description).toContain("karachi-foods");

    const read = await readResource(uri);
    expect(read.error).toBeUndefined();
    const text = read.result!.contents[0]!.text;
    expect(text).toContain("Karachi Foods wants a price list");
    expect(text).toContain("Tags: karachi-foods, follow-up");
    expect(text).toContain("Called Ali, he wants a price list on Friday.");
  });

  it("answers an unknown or malformed note URI with a clear error", async () => {
    const missing = await readResource("note://n_000000000_00000000");
    expect(missing.result).toBeUndefined();
    expect(missing.error?.message).toContain("No note exists at note://n_000000000_00000000");

    const malformed = await readResource("note://not-a-note");
    expect(malformed.error?.message).toContain("is not a note");
  });

  it("reads a note saved before tags existed", async () => {
    // Step 2 notes have no tags field; they must still read as resources.
    const id = "n_000000001_0000abcd";
    await env.NOTES.put(
      `${noteKeyPrefix(currentUser())}${id}`,
      JSON.stringify({ id, title: "Old note", body: "From step 2", createdAt: "2026-12-01T00:00:00.000Z" }),
      { metadata: { title: "Old note", createdAt: "2026-12-01T00:00:00.000Z" } },
    );
    const read = await readResource(`note://${id}`);
    expect(read.result?.contents[0]?.text).toContain("From step 2");

    const got = await callTool<Note>("get_note", { id });
    expect(got.structuredContent?.tags).toEqual([]);
  });
});

describe("resource list-changed notifications", () => {
  it("tells an open subscriptions/listen stream when a note is created and deleted", async () => {
    // Workers won't let one request write to a stream another request opened
    // when both come from this test, so the test builds the same handler the
    // Worker builds (same factory, same notifier) and calls it directly. The
    // real Worker is checked by hand with two curl commands (see NOTES.md).
    const fetchMcp = directHandler();

    const stream = await openListenStream({ resourcesListChanged: true }, fetchMcp);
    try {
      // The server acknowledges the subscription before sending anything else.
      const ack = await stream.next("notifications/subscriptions/acknowledged");
      expect(ack.params?.notifications).toMatchObject({ resourcesListChanged: true });

      const created = await callTool<Note>("create_note", { title: "Lahore Traders", body: "Payment due Monday." }, fetchMcp);
      await stream.next("notifications/resources/list_changed");

      await callTool("delete_note", { id: created.structuredContent!.id }, fetchMcp);
      await stream.next("notifications/resources/list_changed");
    } finally {
      await stream.close();
    }
  });

  it("does not notify a stream that did not ask for resource list changes", async () => {
    const fetchMcp = directHandler();

    const stream = await openListenStream({ toolsListChanged: true }, fetchMcp);
    try {
      await stream.next("notifications/subscriptions/acknowledged");
      await callTool("create_note", { title: "Quiet", body: "No one asked." }, fetchMcp);
      await expect(stream.next("notifications/resources/list_changed", 500)).rejects.toThrow("within 500 ms");
    } finally {
      await stream.close();
    }
  });
});
