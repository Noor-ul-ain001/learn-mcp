import { describe, expect, it } from "vitest";
import { rpc } from "./mcp-client";

interface PromptMessage {
  role: string;
  content: { type: string; text: string };
}

function getPrompt(args: Record<string, string>) {
  return rpc<{ description?: string; messages: PromptMessage[] }>(
    "prompts/get",
    { name: "summarize_notes", arguments: args },
    "summarize_notes",
  );
}

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const reply = await rpc<{ prompts: Array<{ name: string; title?: string; arguments?: Array<{ name: string; required?: boolean }> }> }>(
      "prompts/list",
      {},
    );
    expect(reply.error).toBeUndefined();
    const prompt = reply.result!.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.title).toBe("Summarize notes");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("without a tag, asks for every note and points at the notes tools and resources", async () => {
    const reply = await getPrompt({});
    expect(reply.error).toBeUndefined();
    const [message] = reply.result!.messages;
    expect(message?.role).toBe("user");
    const text = message!.content.text;
    expect(text).toContain("Include every note.");
    expect(text).toContain("list_notes");
    expect(text).toContain("nextCursor");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{id}");
    expect(text).toContain("Do not create, change or delete");
  });

  it("with a tag, only asks for notes with that tag (normalized to lowercase)", async () => {
    const reply = await getPrompt({ tag: "  Karachi-Foods " });
    expect(reply.error).toBeUndefined();
    expect(reply.result!.description).toBe("Summarize the notes tagged karachi-foods");
    expect(reply.result!.messages[0]!.content.text).toContain('Only include notes tagged "karachi-foods"');
  });

  it("rejects a tag that could never match", async () => {
    const reply = await getPrompt({ tag: "Karachi Foods!" });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.message).toContain("lowercase letters, numbers and single hyphens");
  });
});
