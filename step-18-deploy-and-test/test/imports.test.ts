// Step 12: bulk order import through Cloudflare Queues. The tool checks and queues the CSV; the Worker's own queue
// consumer turns rows into orders. Covers: CSV checks, an end-to-end import with bad rows, idempotent retries,
// a removal and a demotion mid-run (authority re-checked at run time), and tenant isolation.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { BATCH_SIZE, MAX_IMPORT_ROWS, parseCsvLine, parseImportCsv, processDeadLetter, processImportMessage, recordImport, toBatches, validateRow } from "../src/imports";
import { asOwner, deleteCompanyData, orgOf, seedOneSale, signUpAndConnect, tool } from "./helpers";

type Co = { token: string; org: string; userId: string };
let a: Co;
let b: Co;
const TODAY = "2026-11-30";
const HEADER = "customer,order_date,product,quantity";
const shared = (orgId: string) => ({ orgId, tier: "shared" as const, databaseBinding: null });

const countOrders = (orgId: string) => asOwner(async (db) => (await db.query(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [orgId])).rows[0].n as number);
const setRole = (userId: string, role: string) => env.AUTH_DB.prepare(`UPDATE member SET role = ? WHERE userId = ?`).bind(role, userId).run();

/** Import ka record seedha (tool ke baghair), taake consumer ko hum khud, apne waqt par chala sakein. */
async function newImport(co: Co, rows: number) {
  const importId = crypto.randomUUID();
  await forTenant(shared(co.org), (db) => recordImport(db, co.org, importId, co.userId, rows));
  return importId;
}
const message = (co: Co, importId: string, lines: string[]) => ({
  envelope: { orgId: co.org, userId: co.userId, requestId: `req-${crypto.randomUUID()}` },
  importId,
  rows: lines.map((l, i) => ({ rowNo: i + 1, fields: parseCsvLine(l) })),
});

async function waitForImport(token: string, importId: string) {
  for (let i = 0; i < 40; i++) {
    const r = await tool(token, "get_import_status", { import_id: importId });
    if (r.structuredContent?.finished) return r;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("import did not finish in 40 seconds");
}

beforeAll(async () => {
  const ua = await signUpAndConnect("ImportA");
  const ub = await signUpAndConnect("ImportB");
  a = { token: ua.token, userId: ua.userId, org: await orgOf(ua.userId) };
  b = { token: ub.token, userId: ub.userId, org: await orgOf(ub.userId) };
  await seedOneSale(a.org, "shared", "Import Customer");
  await seedOneSale(b.org, "shared", "Other Customer");
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(a.org);
  await deleteCompanyData(b.org);
}, 60_000);

describe("step 12: CSV checks (before anything is queued)", () => {
  it("reads quoted fields and checks the header and limits", () => {
    expect(parseCsvLine(`"Lahore, Mart",2026-11-01,"Rice ""Super""",3`)).toEqual(["Lahore, Mart", "2026-11-01", 'Rice "Super"', "3"]);
    expect(parseImportCsv("name,date\nx,y")).toMatchObject({ ok: false });
    expect(parseImportCsv(HEADER)).toMatchObject({ ok: false });
    const tooMany = [HEADER, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, () => "C,2026-11-01,P,1")].join("\n");
    expect(parseImportCsv(tooMany)).toMatchObject({ ok: false });
    const ok = parseImportCsv(`﻿${HEADER}\r\nC,2026-11-01,P,1\r\n\r\nD,2026-11-02,Q,2\r\n`);
    expect(ok).toMatchObject({ ok: true, rows: [{ rowNo: 1 }, { rowNo: 2 }] });
    expect(toBatches(Array.from({ length: 120 }, (_, i) => i)).map((x) => x.length)).toEqual([BATCH_SIZE, BATCH_SIZE, 20]);
  });

  it("validates each row with a reason the model can show", () => {
    expect(validateRow(["C", "2026-11-01", "P", "3"], TODAY)).toMatchObject({ ok: true, quantity: 3 });
    expect(validateRow(["C", "2026-02-30", "P", "3"], TODAY)).toMatchObject({ ok: false });
    expect(validateRow(["C", "2027-01-01", "P", "3"], TODAY)).toMatchObject({ ok: false, error: expect.stringContaining("future") });
    expect(validateRow(["C", "2026-11-01", "P", "0"], TODAY)).toMatchObject({ ok: false });
    expect(validateRow(["C", "2026-11-01", "P", "2.5"], TODAY)).toMatchObject({ ok: false });
    expect(validateRow(["C", "2026-11-01", "P"], TODAY)).toMatchObject({ ok: false, error: expect.stringContaining("columns") });
  });

  it("the tool refuses a bad header and non-admins, and queues nothing", async () => {
    const before = await countOrders(a.org);
    const bad = await tool(a.token, "bulk_import_orders", { csv: "who,what\nx,y" });
    expect(bad.isError).toBe(true);
    await setRole(a.userId, "member");
    try {
      const r = await tool(a.token, "bulk_import_orders", { csv: `${HEADER}\nImport Customer,2026-11-01,Test Product,1` });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("403");
    } finally {
      await setRole(a.userId, "admin");
    }
    expect(await countOrders(a.org)).toBe(before);
  });
});

describe("step 12: import through the queue", () => {
  it("imports good rows in the background and reports bad rows with reasons", async () => {
    const before = await countOrders(a.org);
    const csv = [
      HEADER,
      "Import Customer,2026-11-01,Test Product,2",
      "import customer,2026-11-02,test product,3", // names in any case
      "Import Customer,2026-11-03,No Such Product,1",
      "Nobody Ltd,2026-11-03,Test Product,1",
      "Import Customer,2099-01-01,Test Product,1",
      "Import Customer,2026-11-04,Test Product,-5",
      "Import Customer,2026-11-05,Test Product",
      `"Import Customer",2026-11-06,"Test Product",4`,
    ].join("\n");
    const start = await tool(a.token, "bulk_import_orders", { csv });
    expect(start.isError).toBeFalsy();
    expect(start.structuredContent).toMatchObject({ rows: 8, batches: 1 });
    const done = await waitForImport(a.token, start.structuredContent.importId);
    expect(done.structuredContent).toMatchObject({ status: "queued", finished: true, totalRows: 8, rowsDone: 3, rowsFailed: 5, rowsPending: 0 });
    expect(done.structuredContent.failures.map((f: { row: number }) => f.row)).toEqual([3, 4, 5, 6, 7]);
    expect(await countOrders(a.org)).toBe(before + 3);
    // Bina ID ke: user ka aakhri import.
    expect((await tool(a.token, "get_import_status", {})).structuredContent.importId).toBe(start.structuredContent.importId);
  }, 90_000);

  it("a message delivered twice never creates an order twice", async () => {
    const importId = await newImport(a, 2);
    const msg = message(a, importId, ["Import Customer,2026-11-07,Test Product,1", "Import Customer,2026-11-08,Nope,1"]);
    const before = await countOrders(a.org);
    expect(await processImportMessage(env.AUTH_DB, msg, TODAY)).toBe("ack");
    expect(await processImportMessage(env.AUTH_DB, msg, TODAY)).toBe("ack"); // at-least-once: same message again
    expect(await countOrders(a.org)).toBe(before + 1);
    const s = await tool(a.token, "get_import_status", { import_id: importId });
    expect(s.structuredContent).toMatchObject({ finished: true, rowsDone: 1, rowsFailed: 1 });
  });

  it("the dead-letter consumer marks rows that never ran as failed, so the import finishes", async () => {
    const importId = await newImport(a, 2);
    const msg = message(a, importId, ["Import Customer,2026-11-09,Test Product,1", "Import Customer,2026-11-10,Test Product,1"]);
    expect(await processDeadLetter(env.AUTH_DB, msg)).toBe("ack");
    const s = await tool(a.token, "get_import_status", { import_id: importId });
    expect(s.structuredContent).toMatchObject({ finished: true, rowsDone: 0, rowsFailed: 2 });
  });

  it("drops a malformed message without retrying it", async () => {
    expect(await processImportMessage(env.AUTH_DB, { hello: "world" }, TODAY)).toBe("ack");
  });
});

describe("step 12: authority is re-checked when the batch runs", () => {
  it("a demotion after the import started stops it, with a reason, and writes nothing", async () => {
    const importId = await newImport(a, 1);
    const before = await countOrders(a.org);
    await setRole(a.userId, "member");
    try {
      expect(await processImportMessage(env.AUTH_DB, message(a, importId, ["Import Customer,2026-11-11,Test Product,1"]), TODAY)).toBe("ack");
    } finally {
      await setRole(a.userId, "admin");
    }
    expect(await countOrders(a.org)).toBe(before);
    const s = await tool(a.token, "get_import_status", { import_id: importId });
    expect(s.structuredContent).toMatchObject({ status: "refused", finished: true, rowsDone: 0 });
    expect(s.structuredContent.reason).toContain("no longer an admin");
  });

  it("a removal after the import started stops it too", async () => {
    const importId = await newImport(a, 1);
    const before = await countOrders(a.org);
    const row = await env.AUTH_DB.prepare(`SELECT * FROM member WHERE userId = ?`).bind(a.userId).first<Record<string, unknown>>();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(a.userId).run();
    try {
      expect(await processImportMessage(env.AUTH_DB, message(a, importId, ["Import Customer,2026-11-12,Test Product,1"]), TODAY)).toBe("ack");
    } finally {
      const cols = Object.keys(row!);
      await env.AUTH_DB.prepare(`INSERT INTO member (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => row![c])).run();
    }
    expect(await countOrders(a.org)).toBe(before);
    const reason = await asOwner(async (db) => (await db.query(`SELECT status, reason FROM imports WHERE import_id = $1`, [importId])).rows[0]);
    expect(reason).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer a member") });
  });
});

describe("step 12: tenant isolation", () => {
  it("another company can neither see an import nor feed rows into it", async () => {
    const importId = await newImport(a, 1);
    // B asks for A's import: same answer as an import that does not exist.
    const s = await tool(b.token, "get_import_status", { import_id: importId });
    expect(s.isError).toBe(true);
    // A message claiming B's company with A's import ID: RLS hides the import, so nothing is written anywhere.
    const beforeA = await countOrders(a.org);
    const beforeB = await countOrders(b.org);
    const forged = { ...message(a, importId, ["Other Customer,2026-11-13,Test Product,1"]), envelope: { orgId: b.org, userId: b.userId, requestId: "req-forged" } };
    expect(await processImportMessage(env.AUTH_DB, forged, TODAY)).toBe("ack");
    expect(await countOrders(a.org)).toBe(beforeA);
    expect(await countOrders(b.org)).toBe(beforeB);
    const rows = await asOwner(async (db) => (await db.query(`SELECT count(*)::int AS n FROM import_rows WHERE import_id = $1`, [importId])).rows[0].n);
    expect(rows).toBe(0);
  });
});
