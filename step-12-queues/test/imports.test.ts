import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ImportMessage, ImportStatus } from "../src/imports/contracts";
import { handleDeadLetters, handleImportBatch } from "../src/imports/consumer";
import { parseCsv } from "../src/imports/csv";
import { createImport, importStatus, processBatch } from "../src/imports/store";
import { currentMembership, type TenantContext } from "../src/tenant";
import { readImportCsv } from "../src/tools/imports";
import type { SignedInUser } from "./auth-flow";
import { callTool } from "./mcp-client";
import { asSuperuser } from "./pg";
import { asUser, joinAsMember, setUpCompanies, type Company } from "./tenancy/companies";

// Step 12: background order imports with Queues. The tool checks and queues;
// the consumer re-checks the envelope against the sign-in database before
// every batch, records each row's result with its order in one transaction
// (so a redelivery never doubles an order), and the dead-letter consumer
// finishes imports whose batches ran out of retries.

let alice: Company, carol: Company, bob: Company;
beforeAll(async () => {
  ({ alice, carol, bob } = await setUpCompanies());
});

const GOOD = "2026-03-01,Karachi Foods,Cooking Oil 1L,2";
const csvOf = (...rows: string[]) => ["order_date,customer,product,quantity", ...rows].join("\n");

async function contextOf(user: SignedInUser): Promise<TenantContext> {
  const m = (await currentMembership(env.AUTH_DB, user.userId, user.orgId))!;
  return { orgId: user.orgId, userId: user.userId, role: m.role, tier: m.tier, database: m.database, requestId: crypto.randomUUID() };
}
const databaseOf = (c: Company) => c.database;
const orderCount = (c: Company) =>
  asSuperuser(async (client) => Number((await client.query("select count(*) from orders where org_id = $1", [c.user.orgId])).rows[0].count), databaseOf(c));

/** A MessageBatch the consumer can be called with directly, recording each message's outcome. */
function fakeBatch(queue: string, bodies: unknown[], attempts = 1) {
  const outcomes: Array<"ack" | { retry: unknown } | undefined> = [];
  const messages = bodies.map((body, i) => ({
    id: `m${i}`,
    timestamp: new Date(),
    body,
    attempts,
    ack: () => (outcomes[i] = "ack"),
    retry: (options?: unknown) => (outcomes[i] = { retry: options ?? {} }),
  }));
  return { batch: { queue, messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, outcomes };
}
const QUEUE = "learn-mcp-step-12-order-imports";

function messageFor(caller: TenantContext, importId: string, rows: ImportMessage["rows"]): ImportMessage {
  return { kind: "order-import-batch", tenant: { orgId: caller.orgId, userId: caller.userId, requestId: caller.requestId }, importId, batch: 1, rows };
}
const rowsFrom = (...lines: string[]) => {
  const read = readImportCsv(csvOf(...lines));
  if ("error" in read) throw new Error(read.error);
  return read.rows;
};

describe("reading the CSV", () => {
  it("handles quotes, embedded commas, CRLF and blank lines, keeping line numbers", () => {
    const { rows, error } = parseCsv('a,b\r\n"x, y","say ""hi"""\r\n\r\nlast,row');
    expect(error).toBeNull();
    expect(rows).toEqual([
      { line: 1, fields: ["a", "b"] },
      { line: 2, fields: ["x, y", 'say "hi"'] },
      { line: 4, fields: ["last", "row"] },
    ]);
    expect(parseCsv('a\n"open').error).toMatch(/never closed/);
  });

  it("accepts the four columns in any order and refuses any other header", () => {
    const shuffled = readImportCsv("Quantity,product,CUSTOMER,order_date\n3,Cooking Oil 1L,Karachi Foods,2026-01-05");
    expect(shuffled).toEqual({ rows: [{ line: 2, order_date: "2026-01-05", customer: "Karachi Foods", product: "Cooking Oil 1L", quantity: "3" }] });
    expect(readImportCsv("order_date,customer,product\nx,y,z")).toMatchObject({ error: expect.stringContaining("Missing: quantity") });
    expect(readImportCsv("order_date,customer,product,quantity,org_id\n1,2,3,4,5")).toMatchObject({ error: expect.stringContaining("Not allowed: org_id") });
    expect(readImportCsv("order_date,customer,product,quantity")).toMatchObject({ error: expect.stringContaining("no rows") });
    expect(readImportCsv(csvOf(...Array.from({ length: 2001 }, () => GOOD)))).toMatchObject({ error: expect.stringContaining("at most 2000") });
  });
});

describe("bulk_import_orders and get_import_status, end to end through the queue", () => {
  it("imports the good rows in the background and reports each bad row with its line and reason", async () => {
    const before = await orderCount(alice);
    const csv = csvOf(
      GOOD,
      "2026-03-02,karachi foods,basmati rice 5kg,1",
      "2026-03-03,Nobody Traders,Cooking Oil 1L,1", // line 4: unknown customer
      "2999-01-01,Karachi Foods,Cooking Oil 1L,1", // line 5: future
      "2026-03-04,Karachi Foods,Cooking Oil 1L,lots", // line 6: not a number
      "03/05/2026,Karachi Foods,Cooking Oil 1L,1", // line 7: bad date
      `2026-03-06,"Karachi Foods",Cooking Oil 1L,4`,
    );
    const started = await callTool<{ import_id: string; total_rows: number; batches: number }>("bulk_import_orders", { csv, label: "march.csv" }, asUser(alice.user));
    expect(started.isError, started.content[0]?.text).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ total_rows: 7, batches: 1, status: "queued" });

    let status: ImportStatus | undefined;
    for (let i = 0; i < 60 && !status?.finished; i++) {
      await new Promise((r) => setTimeout(r, 500));
      status = (await callTool<ImportStatus>("get_import_status", { import_id: started.structuredContent!.import_id }, asUser(alice.user))).structuredContent;
    }
    expect(status).toMatchObject({ status: "done", finished: true, total_rows: 7, rows_done: 3, rows_failed: 4, rows_waiting: 0, label: "march.csv" });
    expect(status!.failures.map((f) => f.line)).toEqual([4, 5, 6, 7]);
    expect(status!.failures[0]!.reason).toContain('No customer named "Nobody Traders"');
    expect(status!.failures[1]!.reason).toContain("between 2000-01-01 and today");
    expect(status!.failures[2]!.reason).toContain("not a number");
    expect(status!.failures[3]!.reason).toContain("YYYY-MM-DD");
    expect(await orderCount(alice)).toBe(before + 3);

    // The latest import is the default.
    const latest = await callTool<ImportStatus>("get_import_status", {}, asUser(alice.user));
    expect(latest.structuredContent!.import_id).toBe(started.structuredContent!.import_id);
  });

  it("is admin-only, and shows each user only their own imports", async () => {
    const member = await joinAsMember(alice.user, "Ivan Import");
    const refused = await callTool("bulk_import_orders", { csv: csvOf(GOOD) }, asUser(member));
    expect(refused.content[0]!.text).toContain("Forbidden (403)");
    expect((await callTool("get_import_status", {}, asUser(member))).content[0]!.text).toContain("haven't started any import");

    const aliceLatest = (await callTool<ImportStatus>("get_import_status", {}, asUser(alice.user))).structuredContent!.import_id;
    for (const other of [member, carol.user, bob.user]) {
      const peek = await callTool("get_import_status", { import_id: aliceLatest }, asUser(other));
      expect(peek.isError).toBe(true);
      expect(peek.content[0]!.text).toContain("No import");
    }
  });

  it("refuses a bad header at once, queueing nothing", async () => {
    const result = await callTool("bulk_import_orders", { csv: "date,client,item,qty\n1,2,3,4" }, asUser(alice.user));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("The first line must be the header");
  });
});

describe("the consumer", () => {
  it("never makes a second order when the same message is delivered twice", async () => {
    const caller = await contextOf(carol.user);
    const rows = rowsFrom(GOOD, GOOD, "2026-01-01,Nobody,Cooking Oil 1L,1");
    const importId = await createImport(caller, rows.length, null);
    const before = await orderCount(carol);

    const first = fakeBatch(QUEUE, [messageFor(caller, importId, rows)]);
    await handleImportBatch(first.batch, env);
    expect(first.outcomes).toEqual(["ack"]);
    const again = fakeBatch(QUEUE, [messageFor(caller, importId, rows)], 2);
    await handleImportBatch(again.batch, env);
    expect(again.outcomes).toEqual(["ack"]);

    expect(await processBatch(caller, importId, rows)).toEqual({ created: 0, failed: 0, skipped: 3 });
    expect(await orderCount(carol)).toBe(before + 2);
    expect(await importStatus(caller, importId)).toMatchObject({ status: "done", rows_done: 2, rows_failed: 1 });
  });

  it("stops an import whose admin was removed mid-run, making no order and saying why (dedicated tier)", async () => {
    const admin = await joinAsMember(bob.user, "Rafi Removed");
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'admin\' WHERE "userId" = ? AND "organizationId" = ?').bind(admin.userId, bob.user.orgId).run();
    const caller = await contextOf(admin);
    expect(caller).toMatchObject({ role: "admin", tier: "dedicated" });
    const rows = rowsFrom(GOOD, GOOD);
    const importId = await createImport(caller, rows.length, null);
    const before = await orderCount(bob);

    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(admin.userId, bob.user.orgId).run();
    const run = fakeBatch(QUEUE, [messageFor(caller, importId, rows)]);
    await handleImportBatch(run.batch, env);

    expect(run.outcomes).toEqual(["ack"]);
    expect(await orderCount(bob)).toBe(before);
    expect(await importStatus(caller, importId)).toMatchObject({ status: "refused", finished: true, rows_done: 0, refused_reason: expect.stringContaining("no longer a member") });
  });

  it("stops an import whose admin was demoted to member mid-run", async () => {
    const admin = await joinAsMember(alice.user, "Dara Demoted");
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'admin\' WHERE "userId" = ? AND "organizationId" = ?').bind(admin.userId, alice.user.orgId).run();
    const caller = await contextOf(admin);
    const rows = rowsFrom(...Array.from({ length: 60 }, () => GOOD));
    const importId = await createImport(caller, rows.length, null);
    const before = await orderCount(alice);

    // The first batch runs while they are still an admin…
    await handleImportBatch(fakeBatch(QUEUE, [messageFor(caller, importId, rows.slice(0, 50))]).batch, env);
    // …then they are demoted, and the second batch is refused.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "userId" = ? AND "organizationId" = ?').bind(admin.userId, alice.user.orgId).run();
    await handleImportBatch(fakeBatch(QUEUE, [messageFor(caller, importId, rows.slice(50))]).batch, env);

    expect(await orderCount(alice)).toBe(before + 50);
    expect(await importStatus(caller, importId)).toMatchObject({ status: "refused", rows_done: 50, refused_reason: expect.stringContaining("no longer an admin") });
  });

  it("can't write into another company: an envelope for one company and an import of another is dropped", async () => {
    const aliceCaller = await contextOf(alice.user);
    const importId = await createImport(aliceCaller, 1, null);
    const before = { alice: await orderCount(alice), carol: await orderCount(carol) };

    // Carol's envelope, Alice's import id.
    const forged = fakeBatch(QUEUE, [messageFor(await contextOf(carol.user), importId, rowsFrom(GOOD))]);
    await handleImportBatch(forged.batch, env);
    expect(forged.outcomes).toEqual(["ack"]); // never retried
    expect({ alice: await orderCount(alice), carol: await orderCount(carol) }).toEqual(before);
    expect(await importStatus(aliceCaller, importId)).toMatchObject({ status: "queued", rows_done: 0, rows_failed: 0 });

    // Malformed bodies are acknowledged and dropped, not retried forever.
    const junk = fakeBatch(QUEUE, [{ kind: "order-import-batch", importId, rows: [] }, "hello"]);
    await handleImportBatch(junk.batch, env);
    expect(junk.outcomes).toEqual(["ack", "ack"]);
  });

  it("retries a batch with a growing delay when the company's database can't be reached", async () => {
    const caller = await contextOf(carol.user);
    const importId = await createImport(caller, 1, null);
    const unreachable = { ...caller, requestId: crypto.randomUUID() };
    // A dedicated binding this Worker doesn't have: TenantDatabaseMissing, a retryable failure.
    await env.AUTH_DB.prepare('INSERT INTO "tenant" ("org_id", "tier", "database_binding") VALUES (?, \'dedicated\', \'TENANT_DB_NOT_BOUND\')').bind(carol.user.orgId).run();
    try {
      const run = fakeBatch(QUEUE, [messageFor(unreachable, importId, rowsFrom(GOOD))], 3);
      await handleImportBatch(run.batch, env);
      expect(run.outcomes).toEqual([{ retry: { delaySeconds: 40 } }]);
    } finally {
      await env.AUTH_DB.prepare('DELETE FROM "tenant" WHERE "org_id" = ?').bind(carol.user.orgId).run();
    }
    expect(await importStatus(caller, importId)).toMatchObject({ status: "queued", rows_waiting: 1 });
  });
});

describe("the dead-letter consumer", () => {
  it("marks the rows of a batch that ran out of retries as failed, so the import finishes", async () => {
    const caller = await contextOf(bob.user);
    const rows = rowsFrom(GOOD, GOOD, GOOD);
    const importId = await createImport(caller, rows.length, null);
    await processBatch(caller, importId, rows.slice(0, 1));

    const dead = fakeBatch(`${QUEUE}-dlq`, [messageFor(caller, importId, rows)]);
    await handleDeadLetters(dead.batch, env);
    expect(dead.outcomes).toEqual(["ack"]);
    const status = await importStatus(caller, importId);
    expect(status).toMatchObject({ status: "done", rows_done: 1, rows_failed: 2 });
    expect(status!.failures[0]!.reason).toContain("could not be imported after several tries");
  });
});
