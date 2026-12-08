import { describe, expect, it } from "vitest";
import { callTool, listTools, type ListedTool } from "./mcp-client";

// What the host sees in tools/list is part of the contract: hosts decide
// whether to ask the user before a call from these annotations.
const expectedAnnotations: Record<string, ListedTool["annotations"]> = {
  list_notes: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_note: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_note: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  delete_note: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  list_company_members: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

describe("tool contract", () => {
  it("lists exactly the four notes tools and list_company_members, each with a title, description and output schema", async () => {
    const tools = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expectedAnnotations).sort());

    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length, tool.name).toBeGreaterThan(40);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("marks read tools readOnlyHint and delete_note destructiveHint", async () => {
    const tools = await listTools();
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toEqual(expectedAnnotations[tool.name]);
    }
  });

  it("returns structured content and a short text summary from every tool", async () => {
    const created = await callTool<{ id: string }>("create_note", { title: "Contract", body: "Check the shape." });
    const id = created.structuredContent?.id;

    const results = [
      created,
      await callTool("list_notes", {}),
      await callTool("get_note", { id }),
      await callTool("delete_note", { id }),
    ];

    for (const result of results) {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toBeDefined();
      expect(result.content[0]?.type).toBe("text");
      expect(result.content[0]?.text.length).toBeGreaterThan(0);
      expect(result.content[0]?.text.length).toBeLessThan(500);
    }
  });
});
