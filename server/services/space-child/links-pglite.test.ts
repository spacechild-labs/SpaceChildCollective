import { beforeAll } from "vitest";
import { makePgliteDb } from "../ledger/pglite-harness";
import { describeLinksContract } from "./links-contract";
import { MIGRATION, sqlFixture } from "./links-sql-fixture";

// One database for the file, emptied before each test: starting a new one takes seconds, more on a busy machine.
let opened: ReturnType<typeof makePgliteDb>;
beforeAll(async () => {
  opened = makePgliteDb();
  // The tables come from shared/schema.ts; the SQL file must be harmless on top of them.
  await (await opened).client.exec(MIGRATION);
}, 120_000);

describeLinksContract("pglite", async () => {
  const { db, client } = await opened;
  await client.exec("TRUNCATE space_child_links, user_sessions, users CASCADE");
  return sqlFixture(db);
});
