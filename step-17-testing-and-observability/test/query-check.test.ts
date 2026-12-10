import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, it } from "vitest";
import { signUpAndConnect, type SignedInUser } from "./auth-flow";
import { currentUser, withToken, type McpFetch } from "./mcp-client";
import { asSuperuser, BUSINESS_TABLES } from "./pg";
import { addPrivateOrder, seedCompany } from "./sales-db";
import { expectCreateOrderScoped, expectEveryReadToolScoped } from "./tool-matrix";

// The query check: the same tool matrix as data-matrix.test.ts, with
// row-level security switched OFF, as if the queries ran as a role that
// bypasses it.
//
// Why: the data matrix can't catch a tool query that forgot "org_id = $1".
// The policies still hide Bob's rows, so the tool looks fine. But that query
// is one mistake away from a leak (a role with BYPASSRLS, a policy dropped by
// a later migration, the owner's credentials in Hyperdrive), and lesson 19.10
// says each layer must hold on its own. With the policies off, only the
// tools' own filters stand between the companies, so a query missing one
// shows Bob's rows to Alice and fails here.
//
// Test database only: it changes the tables' settings, and restores them
// afterwards. Files run one at a time (vitest.config.ts), so no other test
// sees the policies off.

let alice: SignedInUser;

beforeAll(async () => {
  alice = currentUser();
  const bob = await signUpAndConnect("Bob");
  await seedCompany(alice.orgId);
  await seedCompany(bob.orgId);
  await addPrivateOrder(bob.orgId, "Bob Secret Traders");

  await asSuperuser(async (client) => {
    for (const table of BUSINESS_TABLES) await client.query(`alter table ${table} disable row level security`);
  });
});

afterAll(async () => {
  await asSuperuser(async (client) => {
    for (const table of BUSINESS_TABLES) {
      await client.query(`alter table ${table} enable row level security`);
      await client.query(`alter table ${table} force row level security`);
    }
  });
});

const asAlice = (): McpFetch => withToken(alice.accessToken, (request) => exports.default.fetch(request));

describe("query check: every tool filters by org_id itself, with row-level security off", () => {
  it("every read tool still shows Alice only her own data", async () => {
    await expectEveryReadToolScoped(asAlice());
  });

  it("create_order still finds only Alice's customer and products", async () => {
    await expectCreateOrderScoped(asAlice());
  });
});
