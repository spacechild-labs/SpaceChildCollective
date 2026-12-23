import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { describeLinksContract } from "./links-contract";
import { MIGRATION, sqlFixture } from "./links-sql-fixture";

/** The real store on a real Postgres. LEDGER_TEST_DATABASE_URL must be an EMPTY throwaway database named "...test...". */
const url = process.env.LEDGER_TEST_DATABASE_URL;
if (!url) {
  describe("Space Child links (real Postgres)", () => {
    it.skip("set LEDGER_TEST_DATABASE_URL to a throwaway Postgres whose db name contains 'test'", () => {});
  });
} else {
  const dbName = new URL(url).pathname.slice(1);
  if (!dbName.includes("test")) throw new Error(`refusing to run destructive store tests against database "${dbName}"`);
  let pool: any;
  let db: any;

  beforeAll(async () => {
    const pg = (await import("pg")).default;
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api");
    const { users, userSessions } = await import("@shared/schema");
    pool = new pg.Pool({ connectionString: url });
    db = drizzle(pool);
    // The tables as they are before this change, then the SQL file, twice.
    const has = (await pool.query("SELECT to_regclass('public.users') AS t")).rows[0].t;
    if (!has) for (const s of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ users, userSessions }))) await pool.query(s);
    await pool.query(MIGRATION);
    await pool.query(MIGRATION);
  }, 60_000);
  beforeEach(async () => { await pool.query("TRUNCATE space_child_links, user_sessions"); await pool.query("DELETE FROM users"); });
  afterAll(async () => { await pool?.end(); });

  describeLinksContract("real Postgres", async () => sqlFixture(db));

  describe("Space Child links (Postgres only)", () => {
    it("disconnecting signs out the account's other sessions, and nobody else's", async () => {
      const f = sqlFixture(db);
      const [u, v] = [await f.addUser("nora"), await f.addUser("omar")];
      await f.links.join("A", [], u.id);
      for (const [sid, userId] of [["mine", u.id], ["thief", u.id], ["omars", v.id], ["anon", undefined]]) {
        await pool.query("INSERT INTO user_sessions (sid, sess, expire) VALUES ($1, $2, now() + interval '1 day')", [sid, JSON.stringify({ cookie: {}, userId })]);
      }
      await f.links.unlink(u.id, "mine");
      expect((await pool.query("SELECT sid FROM user_sessions ORDER BY sid")).rows.map((r: any) => r.sid)).toEqual(["anon", "mine", "omars"]);
    });

    it("deleting an account removes its links", async () => {
      const f = sqlFixture(db);
      const u = await f.addUser("nora");
      await f.links.join("B", ["A"], u.id);
      await pool.query("DELETE FROM users WHERE id = $1", [u.id]);
      expect(await f.rows()).toHaveLength(0);
    });

    it("the SQL file makes the same table as shared/schema.ts", async () => {
      const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api");
      const { users, spaceChildLinks } = await import("@shared/schema");
      const shape = async (table: string) => ({
        cols: (await pool.query("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY column_name", [table])).rows,
        idx: (await pool.query("SELECT replace(indexdef, $1, 'T') AS d FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1 ORDER BY 1", [table])).rows.map((r: any) => r.d.replace(/INDEX \S+ ON/, "INDEX ON")),
      });
      const made = await shape("space_child_links");
      const statements = (await generateMigration(generateDrizzleJson({ users }), generateDrizzleJson({ users, spaceChildLinks })))
        .map((s) => s.replace(/space_child_links/g, "sc_links_from_schema"));
      try {
        for (const s of statements) await pool.query(s);
        expect(await shape("sc_links_from_schema")).toEqual(made);
      } finally {
        await pool.query("DROP TABLE IF EXISTS sc_links_from_schema");
      }
    });
  });
}
