import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// 2026-07-28 spec: har request apne _meta mein protocol version aur client capabilities bhejti hai.
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1" },
};

type ToolResult = {
  content: { text: string }[];
  structuredContent?: Record<string, any>; // test mein shape tool ke hisaab se badalti hai
  isError?: boolean;
};

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, name = "") {
  const res = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      "Mcp-Name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: META } }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { result: any; error?: { message: string } };
}

const call = async (name: string, args: Record<string, unknown>) =>
  (await rpc("tools/call", { name, arguments: args }, name)).result as ToolResult;

describe("step 02 notes tools", () => {
  it("lists the four notes tools with the right annotations", async () => {
    const { result } = await rpc("tools/list", {});
    const tools = Object.fromEntries(result.tools.map((t: any) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(tools.list_notes.annotations.readOnlyHint).toBe(true);
    expect(tools.get_note.annotations.readOnlyHint).toBe(true);
    expect(tools.delete_note.annotations.destructiveHint).toBe(true);
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await call("create_note", {
      title: "Karachi Foods wants price list",
      body: "Called Ali at Karachi Foods, wants a price list on Friday.",
      customer: "Karachi Foods",
    });
    expect(created.isError).toBeFalsy();
    const id = created.structuredContent!.id as string;

    const got = await call("get_note", { id });
    expect(got.structuredContent!.body).toContain("price list on Friday");

    const listed = await call("list_notes", {});
    expect(listed.structuredContent!.notes.map((n: any) => n.id)).toContain(id);

    const deleted = await call("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    const gone = await call("get_note", { id });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain("Call list_notes");
  });

  it("returns a clear error when deleting a note that does not exist", async () => {
    const res = await call("delete_note", { id: crypto.randomUUID() });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("nothing was deleted");
  });

  it("rejects invalid input (empty title)", async () => {
    const res = await call("create_note", { title: "", body: "x" });
    expect(res.isError).toBe(true);
  });
});
