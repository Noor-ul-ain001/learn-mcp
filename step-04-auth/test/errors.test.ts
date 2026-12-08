import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { noteKeyPrefix } from "../src/notes-store";
import { callTool, currentUser } from "./mcp-client";

// Every failure comes back as a tool result with isError: true and a message
// that tells the model what to do next. Nothing is thrown at the client.

async function expectToolError(name: string, args: Record<string, unknown>, ...hints: string[]) {
  const result = await callTool(name, args);
  expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
  const text = result.content[0]?.text ?? "";
  for (const hint of hints) expect(text).toContain(hint);
  return text;
}

describe("recoverable errors: invalid input", () => {
  it("explains a missing or malformed note ID and points to list_notes", async () => {
    await expectToolError("get_note", {}, "id is required");
    await expectToolError("get_note", { id: "not-a-note-id" }, "not a note ID", "list_notes");
    await expectToolError("delete_note", { id: "42" }, "not a note ID", "list_notes");
  });

  it("explains how to fix a bad title or body", async () => {
    await expectToolError("create_note", { title: "   ", body: "text" }, "title is empty");
    await expectToolError("create_note", { title: "t".repeat(101), body: "text" }, "100 characters");
    await expectToolError("create_note", { title: "Title" }, "body is required");
    await expectToolError("create_note", { title: "Title", body: "b".repeat(5001) }, "5,000 characters");
    await expectToolError("create_note", { title: "Title", body: "text", tags: ["Karachi Foods"] }, "lowercase letters, numbers and single hyphens");
    await expectToolError("create_note", { title: "Title", body: "text", tags: ["a", "b", "c", "d", "e", "f"] }, "at most 5 tags");
  });

  it("explains a bad limit", async () => {
    await expectToolError("list_notes", { limit: 0 }, "at least 1");
    await expectToolError("list_notes", { limit: 500 }, "at most 50");
  });
});

describe("recoverable errors: not found and bad cursors", () => {
  it("reports a note that does not exist, for both get and delete", async () => {
    const id = "n_0mxea2a96_00000000";
    await expectToolError("get_note", { id }, `No note has the ID ${id}`, "list_notes");
    await expectToolError("delete_note", { id }, "nothing was deleted", "list_notes");
  });

  it("tells the model to restart listing when a cursor is not valid", async () => {
    await expectToolError("list_notes", { cursor: "made-up-cursor" }, "without a cursor");
  });
});

describe("recoverable errors: storage problems", () => {
  it("returns a readable error when a stored note can't be read", async () => {
    // Write a broken value straight into KV, as a storage problem would.
    const id = "n_0mxea2a96_bbbbbbbb";
    await env.NOTES.put(`${noteKeyPrefix(currentUser())}${id}`, "{ this is not json");

    const text = await expectToolError("get_note", { id }, "could not be read", "Try get_note again");
    expect(text).not.toContain("SyntaxError");
  });
});
