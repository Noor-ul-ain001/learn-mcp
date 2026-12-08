import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { signUpAndConnect, type SignedInUser } from "./auth-flow";
import { callTool, currentUser, rpc, withToken, type McpFetch } from "./mcp-client";

// Each user's notes are theirs alone, and admin tools check the role.
// "Alice" is the user test/setup.ts signed in; "Bob" signs up here, so he has
// his own personal company.

interface Note {
  id: string;
  title: string;
}
interface Member {
  email: string;
  role: string;
}

const asUser = (user: SignedInUser): McpFetch => withToken(user.accessToken, (request) => exports.default.fetch(request));

describe("notes are private to their owner", () => {
  it("lets no other user list, read, delete or attach a note", async () => {
    const alice = asUser(currentUser());
    const bob = asUser(await signUpAndConnect("Bob"));

    const created = await callTool<Note>("create_note", { title: "Alice only", body: "Karachi Foods pricing." }, alice);
    const id = created.structuredContent!.id;

    // Bob's list does not include it.
    const bobList = await callTool<{ notes: Note[] }>("list_notes", {}, bob);
    expect(bobList.structuredContent?.notes.map((n) => n.id)).not.toContain(id);

    // Reading it by ID behaves exactly like a note that does not exist.
    const bobRead = await callTool("get_note", { id }, bob);
    expect(bobRead.isError).toBe(true);
    expect(bobRead.content[0]?.text).toContain(`No note has the ID ${id}`);

    // Deleting it does nothing...
    const bobDelete = await callTool("delete_note", { id }, bob);
    expect(bobDelete.isError).toBe(true);

    // ...and neither does reading it as a resource or finding it in the list.
    const bobResource = await rpc("resources/read", { uri: `note://${id}` }, `note://${id}`, bob);
    expect(bobResource.error?.message).toContain("No note exists");
    const bobResources = await rpc<{ resources: Array<{ uri: string }> }>("resources/list", {}, undefined, bob);
    expect(bobResources.result?.resources.map((r) => r.uri)).not.toContain(`note://${id}`);

    // Alice still has her note.
    const aliceRead = await callTool<Note>("get_note", { id }, alice);
    expect(aliceRead.structuredContent?.title).toBe("Alice only");
  });
});

describe("list_company_members is for admins only", () => {
  it("shows an admin the members of their own company only", async () => {
    const other = await signUpAndConnect("Someone Else");
    const result = await callTool<{ members: Member[] }>("list_company_members", {}, asUser(currentUser()));
    expect(result.isError).toBeFalsy();
    const emails = result.structuredContent!.members.map((m) => m.email);
    expect(emails).toEqual([currentUser().email]);
    expect(emails).not.toContain(other.email);
    expect(result.structuredContent!.members[0]?.role).toBe("admin");
  });

  it("refuses a member with a clear 403-style error", async () => {
    const carol = await signUpAndConnect("Carol");
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", carol.userId).run();

    const result = await callTool("list_company_members", {}, asUser(carol));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    expect(result.content[0]?.text).toContain("only an admin");
  });
});
