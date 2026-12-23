import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import { sql } from "drizzle-orm";
import * as baseSchema from "@shared/schema";
import * as ledgerSchema from "@shared/ledger-schema";
import { DrizzleLedgerStore } from "../services/ledger/drizzle-store";
import { makePgliteDb } from "../services/ledger/pglite-harness";
import { LedgerService, type PublicEvent } from "../services/ledger/service";
import { drizzleLinks, type SpaceChildLinks } from "../services/space-child/links";
import { serve } from "../test-utils/serve";
import { createBuilderDoor, doorSignature, drizzleDoorWrite, type DoorWrite } from "./builder-door";

/**
 * The door's writing calls on a real SQL database: the check of the name and the record are one transaction.
 * Always on PGlite; also on a real Postgres when LEDGER_TEST_DATABASE_URL names a throwaway database whose name
 * contains "test" (the tables are made in a schema of their own there, and dropped afterwards).
 */

const SECRET = "test-only-door-secret-0123456789abcdef";
const NORA = "11111111-1111-4111-8111-111111111111";
const { users } = baseSchema;

interface Sql { db: any; close(): Promise<void>; raw?: (q: string) => Promise<unknown> }

function describeDoorSql(name: string, open: () => Promise<Sql>, parallel: boolean) {
  describe(`builder door writes (${name})`, () => {
    let s: Sql;
    let links: SpaceChildLinks;
    let svc: LedgerService;
    let write: DoorWrite;
    let nora: any;
    let omar: any;
    let announced: Array<PublicEvent & { stored: number }>;
    let srv: { base: string; close(): Promise<void> };

    const count = async (table: string) => Number((await s.db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table}`))).rows[0].n);
    const counts = async () => ({ records: await count("ledger_records"), outbox: await count("ledger_outbox"), campaigns: await count("ledger_campaigns") });
    const addUser = async (username: string) => (await s.db.insert(users).values({ username, displayName: username, zkpCommitment: "x", userType: "human" }).returning())[0];
    const actor = (u: any) => ({ id: u.id, username: u.username, userType: "human" as const, role: "user" as const, canRelease: false });
    const rec = (over: Record<string, unknown> = {}) => ({
      campaignId: "tides", kind: "result", title: "It held", body: "Text", standing: "measured",
      evidence: [{ label: "data.csv", url: "https://example.test/data.csv", sha256: "a".repeat(64), bytes: 12 }], clientRef: `builder:${randomUUID()}`, ...over,
    });
    async function call(op: string, rest: Record<string, unknown>, expectUsername = "nora") {
      const body = JSON.stringify({ op, scUserId: NORA, expectUsername, ...rest });
      const time = String(Math.floor(Date.now() / 1000));
      const nonce = randomUUID().replace(/-/g, "");
      const res = await fetch(`${srv.base}/api/builder-door`, {
        method: "POST", body,
        headers: { "Content-Type": "application/json", "x-scrc-time": time, "x-scrc-nonce": nonce, "x-scrc-sig": doorSignature(SECRET, time, nonce, body) },
      });
      return { status: res.status, json: await res.json() as any };
    }
    const moveToOmar = async () => { await links.unlink(nora.id, "sid"); expect(await links.join(NORA, [], omar.id)).toEqual({ ok: true }); };

    beforeAll(async () => { s = await open(); }, 120_000);
    afterAll(async () => { await s?.close(); });
    beforeEach(async () => {
      vi.stubEnv("RESEARCH_DOOR_SECRET", SECRET);
      await s.db.execute(sql.raw("TRUNCATE ledger_outbox, ledger_releases, ledger_records, ledger_campaigns, space_child_links, user_sessions, users CASCADE"));
      [nora, omar] = [await addUser("nora"), await addUser("omar")];
      links = drizzleLinks(s.db);
      await links.join(NORA, [], nora.id);
      announced = [];
      // What is announced must already be there for anyone who looks.
      svc = new LedgerService(new DrizzleLedgerStore(s.db), { onPublic: (e) => { void count("ledger_records").then((stored) => announced.push({ ...e, stored })); } });
      await svc.createCampaign(actor(nora), { id: "tides", title: "Tides" });
      write = drizzleDoorWrite(s.db, svc);
      const app = express();
      app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
      app.post("/api/builder-door", createBuilderDoor({ links, svc, write, startedAt: Date.now() - 5_000 }));
      srv = await serve(app);
    });
    afterEach(async () => { await s.raw?.("ROLLBACK"); await srv.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

    it("files once, with its event, and announces it after it is stored", async () => {
      const record = rec();
      const a = await call("file", { record });
      expect(a.json).toMatchObject({ created: true, record: { authorUsername: "nora" } });
      expect(await counts()).toEqual({ records: 1, outbox: 1, campaigns: 1 });
      const b = await call("file", { record });
      expect([b.json.created, b.json.record.id]).toEqual([false, a.json.record.id]);
      const other = await call("file", { record: { ...record, title: "Other" } });
      expect([other.status, other.json.error]).toEqual([409, "client_ref_reused"]);
      expect(await counts()).toEqual({ records: 1, outbox: 1, campaigns: 1 });
      await vi.waitFor(() => expect(announced).toEqual([{ type: "filed", id: a.json.record.id, kind: "result", campaignId: "tides", stored: 1 }]));
    });

    it("two at once with one reference give one record", async () => {
      const record = rec();
      const got = await Promise.all([call("file", { record }), call("file", { record })]);
      expect(got.map((g) => g.status)).toEqual([200, 200]);
      expect(new Set(got.map((g) => g.json.record.id)).size).toBe(1);
      expect((await counts()).records).toBe(1);
    });

    it("another name than the account's writes nothing", async () => {
      const before = await counts();
      expect(await call("file", { record: rec() }, "omar")).toEqual({ status: 409, json: { error: "account_changed" } });
      expect(await call("campaign.create", { campaign: { id: "waves", title: "Waves" } }, "omar")).toEqual({ status: 409, json: { error: "account_changed" } });
      await moveToOmar();
      expect(await call("file", { record: rec() })).toEqual({ status: 409, json: { error: "account_changed" } });
      expect(await call("campaign.create", { campaign: { id: "waves", title: "Waves" } })).toEqual({ status: 409, json: { error: "account_changed" } });
      expect(await counts()).toEqual(before);
      expect((await call("file", { record: rec() }, "omar")).json).toMatchObject({ created: true, record: { authorUsername: "omar" } });
    });

    it("an account given admin, release or invite rights still files, as a plain member, and sign-in stays shut", async () => {
      const rightsList = ["role = 'admin'", "can_release = true", "can_invite = true"];
      for (const [i, rights] of rightsList.entries()) {
        await s.db.execute(sql.raw(`UPDATE users SET role = 'user', can_release = false, can_invite = false`));
        await s.db.execute(sql.raw(`UPDATE users SET ${rights} WHERE username = 'nora'`));
        const before = await counts();
        for (const bad of [{ held: true }, { setsStatus: "closed" }, { kind: "decision" }, { kind: "correction" }, { correctsId: "x" }]) {
          const r = await call("file", { record: rec(bad) });
          expect([rights, bad, r.status, r.json.error]).toEqual([rights, bad, 400, "invalid_input"]);
        }
        expect(await counts()).toEqual(before);
        expect([rights, (await call("file", { record: rec() })).json]).toMatchObject([rights, { created: true, record: { authorUsername: "nora" } }]);
        expect((await call("campaign.create", { campaign: { id: `waves${i}`, title: "Waves" } })).json).toMatchObject({ created: true, campaign: { ownerUsername: "nora" } });
        // The name the person saw is still checked.
        expect(await call("file", { record: rec() }, "omar")).toEqual({ status: 409, json: { error: "account_changed" } });
        expect(await counts()).toEqual({ records: before.records + 1, outbox: before.outbox + 1, campaigns: before.campaigns + 1 });
        expect((await links.resolve(NORA, [])).kind).toBe("privileged");
      }
      expect(Number((await s.db.execute(sql.raw("SELECT count(*)::int AS n FROM ledger_records WHERE held OR sets_status IS NOT NULL"))).rows[0].n)).toBe(0);
    });

    it("starts a research project once; a taken address leaves the step usable", async () => {
      const campaign = { id: "waves", title: "Waves", summary: "S", links: [{ label: "Site", url: "https://example.test" }] };
      expect((await call("campaign.create", { campaign })).json).toMatchObject({ created: true, campaign: { id: "waves", ownerUsername: "nora" } });
      expect((await call("campaign.create", { campaign })).json).toMatchObject({ created: false, campaign: { id: "waves" } });
      const taken = await call("campaign.create", { campaign: { ...campaign, title: "X" } });
      expect([taken.status, taken.json.error]).toEqual([409, "campaign_id_taken"]);
      expect((await counts()).campaigns).toBe(2);
    });

    it("when the step fails after the record was written, the record is not kept and nothing is announced", async () => {
      await expect(write(NORA, async (user, ledger) => {
        expect(user?.username).toBe("nora");
        expect((await ledger.file(actor(user), rec(), "builder")).created).toBe(true);
        throw new Error("lost");
      })).rejects.toThrow("lost");
      expect(await counts()).toEqual({ records: 0, outbox: 0, campaigns: 1 });
      await new Promise((r) => setTimeout(r, 50));
      expect(announced).toEqual([]);
    });

    it("gives no account for an unknown id, and the account for an older id", async () => {
      expect(await write("stranger", async (user) => user)).toBeUndefined();
      await links.unlink(nora.id, "sid");
      await links.join("new-id", [NORA], nora.id);
      expect((await write(NORA, async (user) => user))?.username).toBe("nora");
    });

    it("a join that starts during a write takes effect only after the write is done", async () => {
      const order: string[] = [];
      let letGo!: () => void;
      const held = new Promise<void>((r) => { letGo = r; });
      let inside!: () => void;
      const started = new Promise<void>((r) => { inside = r; });
      const filing = write(NORA, async (user, ledger) => {
        inside();
        await held;
        const out = await ledger.file(actor(user), rec(), "builder");
        order.push("written");
        return out.record.authorUsername;
      });
      await started;
      const joining = moveToOmar().then(() => { order.push("joined"); });
      await new Promise((r) => setTimeout(r, 200));
      expect(order).toEqual([]);
      letGo();
      expect(await filing).toBe("nora");
      await joining;
      expect(order).toEqual(["written", "joined"]);
      expect((await links.accountFor(NORA))?.username).toBe("omar");
    });

    it.runIf(parallel)("a write that starts during a join waits for it, then sees the new account", async () => {
      // Another connection is in the middle of joining the person to omar's account.
      await s.raw!("BEGIN");
      await s.raw!("SELECT pg_advisory_xact_lock(727001)");
      await s.raw!(`UPDATE space_child_links SET user_id = '${omar.id}' WHERE sc_user_id = '${NORA}'`);
      let answered = false;
      const filing = call("file", { record: rec() }).then((r) => { answered = true; return r; });
      await new Promise((r) => setTimeout(r, 300));
      expect(answered).toBe(false);
      await s.raw!("COMMIT");
      expect(await filing).toEqual({ status: 409, json: { error: "account_changed" } });
      expect((await counts()).records).toBe(0);
    });

    it.runIf(parallel)("the account cannot be renamed while its record is being written", async () => {
      let letGo!: () => void;
      const held = new Promise<void>((r) => { letGo = r; });
      let inside!: () => void;
      const started = new Promise<void>((r) => { inside = r; });
      const filing = write(NORA, async (user, ledger) => { inside(); await held; return (await ledger.file(actor(user), rec(), "builder")).record; });
      await started;
      let renamed = false;
      const renaming = s.raw!(`UPDATE users SET username = 'nora2' WHERE id = '${nora.id}'`).then(() => { renamed = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(renamed).toBe(false);
      letGo();
      expect((await filing).authorUsername).toBe("nora");
      await renaming;
    });
  });
}

describeDoorSql("pglite", async () => {
  const { db, client } = await makePgliteDb();
  return { db, close: () => client.close() };
}, false);

const url = process.env.LEDGER_TEST_DATABASE_URL;
if (url) {
  if (!new URL(url).pathname.slice(1).includes("test")) throw new Error("refusing to run the door tests against a database whose name has no 'test' in it");
  const SCHEMA = "builder_door_test";
  describeDoorSql("real Postgres", async () => {
    const pg = (await import("pg")).default;
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api");
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${SCHEMA}` });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    const ddl = await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ ...baseSchema, ...ledgerSchema }));
    for (const statement of ddl) await pool.query(statement.replace(/"public"\./g, `"${SCHEMA}".`));
    const other = await pool.connect();
    return {
      db: drizzle(pool),
      raw: (q) => other.query(q),
      close: async () => { other.release(); await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end(); },
    };
  }, true);
}
