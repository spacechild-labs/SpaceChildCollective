import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import express from "express";
import type { User } from "@shared/schema";
import { MemoryLedgerStore } from "../services/ledger/memory-store";
import { LedgerService } from "../services/ledger/service";
import { MemoryLinkDb } from "../services/space-child/memory-links";
import { serve } from "../test-utils/serve";
import { createBuilderDoor, doorSignature } from "./builder-door";

const SECRET = "test-only-door-secret-0123456789abcdef";
const T0 = 1_797_900_000_000;
const NORA = "11111111-1111-4111-8111-111111111111";
const ref = () => `builder:${randomUUID()}`;

let db: MemoryLinkDb;
let svc: LedgerService;
let nora: User;
let clock: number;
let lines: string[];
let srv: { base: string; close(): Promise<void> };
let omar: User;
let store: MemoryLedgerStore;
/** Runs once, right after the door's first look at who the id opens. */
let afterFirstLook: (() => Promise<void>) | undefined;
const records = async () => (await store.listRecords({ limit: 200 }, { includeHeld: true })).length;

const nonce = () => randomUUID().replace(/-/g, "");
async function raw(body: string, headers: Record<string, string>) {
  const res = await fetch(`${srv.base}/api/builder-door`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
  return { status: res.status, json: await res.json() as any };
}
function signed(body: string, over: { secret?: string; time?: string; nonce?: string } = {}) {
  const time = over.time ?? String(Math.floor(clock / 1000));
  const n = over.nonce ?? nonce();
  return { "x-scrc-time": time, "x-scrc-nonce": n, "x-scrc-sig": doorSignature(over.secret ?? SECRET, time, n, body) };
}
const WRITES = ["file", "campaign.create"];
/** A writing call names the account the person was shown ("nora" unless the test says otherwise; null leaves it out). */
const call = (op: string, rest: Record<string, unknown> = {}, scUserId = NORA) => {
  const { expectUsername = WRITES.includes(op) ? "nora" : undefined, ...other } = rest;
  const body = JSON.stringify({ op, scUserId, ...(expectUsername === null ? {} : { expectUsername }), ...other });
  return raw(body, signed(body));
};
const rec = (over: Record<string, unknown> = {}) => ({
  campaignId: "tides", kind: "result", title: "It held", body: "Text", standing: "measured",
  evidence: [{ label: "data.csv", url: "https://example.test/data.csv", sha256: "a".repeat(64), bytes: 12 }], clientRef: ref(), ...over,
});

beforeEach(async () => {
  vi.stubEnv("RESEARCH_DOOR_SECRET", SECRET);
  vi.spyOn(console, "error").mockImplementation((...a) => { lines.push(a.join(" ")); });
  clock = T0;
  lines = [];
  db = new MemoryLinkDb();
  nora = db.addUser({ username: "nora", displayName: "Nora" });
  omar = db.addUser({ username: "omar" });
  await db.store.join(NORA, ["old-id"], nora.id);
  store = new MemoryLedgerStore([nora, omar]);
  afterFirstLook = undefined;
  svc = new LedgerService(store, { now: () => new Date(clock) });
  await svc.createCampaign({ id: nora.id, username: "nora", userType: "human", role: "user", canRelease: false }, { id: "tides", title: "Tides" });
  await svc.createCampaign({ id: omar.id, username: "omar", userType: "human", role: "user", canRelease: false }, { id: "clouds", title: "Clouds and TIDES" });
  const app = express();
  app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
  app.post("/api/builder-door", createBuilderDoor({
    // A copy, as a database read gives: what changes after the first look is not seen through it.
    links: { accountFor: async (id) => { const u = await db.store.accountFor(id); const seen = u && { ...u }; const then = afterFirstLook; afterFirstLook = undefined; await then?.(); return seen; } },
    svc, write: (id, fn) => db.locked(id, (user) => fn(user, svc)),
    log: (l) => lines.push(l), now: () => clock, startedAt: T0 - 5_000,
  }));
  srv = await serve(app);
});
afterEach(async () => { await srv.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("who may call", () => {
  it("matches the agreed test value", async () => {
    const body = `{"op":"me","scUserId":"${NORA}"}`;
    const n = "000102030405060708090a0b0c0d0e0f";
    const sig = "452e4feee98f5de542ad27d79e2135d98ad6027b063d73acb6579a3e00f562c3";
    expect(doorSignature(SECRET, "1797900000", n, body)).toBe(sig);
    const r = await raw(body, { "x-scrc-time": "1797900000", "x-scrc-nonce": n, "x-scrc-sig": sig });
    expect(r).toEqual({ status: 200, json: { account: { username: "nora", displayName: "Nora" } } });
  });

  it("is closed without a secret, or with a short one", async () => {
    for (const s of ["", "short"]) {
      vi.stubEnv("RESEARCH_DOOR_SECRET", s);
      expect(await call("me")).toEqual({ status: 503, json: { error: "door_closed" } });
    }
  });

  it("refuses every bad header, a changed body, a late, early or repeated call, all with the same words", async () => {
    const body = JSON.stringify({ op: "me", scUserId: NORA });
    const good = signed(body);
    const bad = { status: 401, json: { error: "bad_signature" } };
    for (const h of ["x-scrc-time", "x-scrc-nonce", "x-scrc-sig"] as const) {
      const { [h]: _gone, ...rest } = good;
      expect(await raw(body, rest)).toEqual(bad);
      expect(await raw(body, { ...good, [h]: good[h].toUpperCase() + "Z" })).toEqual(bad);
    }
    expect(await raw(body.replace(NORA, "someone"), good)).toEqual(bad);
    expect(await raw(body, signed(body, { secret: SECRET + "x" }))).toEqual(bad);
    expect(await raw(body, signed(body, { time: String(T0 / 1000 + 61) }))).toEqual(bad);
    // Signed before this server started, by someone without the secret: no different from any other bad call.
    expect(await raw(body, signed(body, { secret: SECRET + "x", time: String(T0 / 1000 - 6) }))).toEqual(bad);
    expect((await raw(body, good)).status).toBe(200);
    expect(await raw(body, good)).toEqual(bad);
    clock += 61_000;
    expect(await raw(body, signed(body, { time: String(T0 / 1000) }))).toEqual(bad);
  });

  it("bad calls, however many, never shut out a good one from the same address", async () => {
    expect((await Promise.all(Array.from({ length: 60 }, () => call("me")))).every((r) => r.status === 200)).toBe(true);
    const body = JSON.stringify({ op: "me", scUserId: NORA });
    for (let i = 0; i < 100; i++) expect((await raw("{}", {})).status).toBe(401);
    for (let i = 0; i < 100; i++) expect((await raw(body, signed(body, { secret: SECRET + "x" }))).status).toBe(401);
    expect((await call("me")).status).toBe(200);
    expect((await call("file", { record: rec() })).json.created).toBe(true);
  });

  it("a call signed before this server started is told to wait, does nothing, and does not count against later calls", async () => {
    // A used nonce is forgotten on a restart. The portal's clock may be behind: here by 6 to 20 seconds.
    const record = rec();
    const early = async (op: string, rest: Record<string, unknown>, secondsBefore: number) => {
      const body = JSON.stringify({ op, scUserId: NORA, ...rest });
      return raw(body, signed(body, { time: String(T0 / 1000 - 5 - secondsBefore) }));
    };
    expect(await early("me", {}, 1)).toEqual({ status: 503, json: { error: "just_started", retryAfter: 1 } });
    expect(await early("file", { expectUsername: "nora", record }, 15)).toEqual({ status: 503, json: { error: "just_started", retryAfter: 15 } });
    for (let i = 0; i < 100; i++) expect((await early("me", {}, 3)).status).toBe(503);
    expect(await records()).toBe(0);
    expect((await call("me")).status).toBe(200);
    // The same record sent again once the clocks allow it is filed once.
    expect((await call("file", { record })).json.created).toBe(true);
    expect(await records()).toBe(1);
  });

  it("knows the person by current or older id, and nobody else", async () => {
    expect((await call("me", {}, "old-id")).json.account.username).toBe("nora");
    expect(await call("me", {}, "stranger")).toEqual({ status: 404, json: { error: "no_account" } });
    nora.userType = "agent";
    expect(await call("me")).toEqual({ status: 403, json: { error: "account_not_human" } });
  });

  it("serves an account with admin, release or invite rights, but only ever as a plain member", async () => {
    const plain = { id: omar.id, username: "omar", userType: "human" as const, role: "user" as const, canRelease: false };
    const hidden = await svc.file(plain, { campaignId: "clouds", kind: "note", title: "SECRET", held: true }, "web");
    for (const [i, rights] of ([{ role: "admin" }, { canRelease: true }, { canInvite: true }] as const).entries()) {
      Object.assign(nora, { role: "user", canRelease: false, canInvite: false }, rights);
      // The answer says nothing about the account's rights.
      expect(await call("me")).toEqual({ status: 200, json: { account: { username: "nora", displayName: "Nora" } } });
      expect((await call("campaigns")).json.campaigns).toHaveLength(2 + i);
      // Read as a visitor: a record held for approval stays hidden, whatever the account may see on the site.
      expect(await call("record", { recordId: hidden.record.id })).toEqual({ status: 404, json: { error: "not_found" } });
      expect((await call("campaign", { campaignId: "clouds" })).json.records).toEqual([]);
      // No admin power has a way in: each of these is refused before anything is looked at.
      for (const [op, rest] of [["release", { recordId: hidden.record.id }], ["file", { record: rec({ held: true }) }],
        ["file", { record: rec({ setsStatus: "closed" }) }], ["file", { record: rec({ kind: "decision" }) }],
        ["file", { record: rec({ kind: "correction" }) }], ["file", { record: rec({ correctsId: hidden.record.id }) }],
        ["file", { record: rec({ released: true }) }], ["file", { record: rec({ role: "admin" }) }],
        ["me", { role: "admin" }], ["campaign.create", { campaign: { id: `x${i}`, title: "X", status: "closed" } }],
        ["campaign.create", { campaign: { id: `x${i}`, title: "X", ownerUsername: "omar" } }]] as const) {
        const r = await call(op, rest);
        expect([op, rest, r.status, r.json.error]).toEqual([op, rest, 400, "invalid_input"]);
      }
      const before = await records();
      expect((await call("file", { record: rec() })).json).toMatchObject({ created: true, record: { authorUsername: "nora" } });
      expect((await call("campaign.create", { campaign: { id: `waves${i}`, title: "Waves", summary: "", links: [] } })).json)
        .toMatchObject({ created: true, campaign: { ownerUsername: "nora" } });
      expect(await records()).toBe(before + 1);
    }
    // What was filed is what a plain member files: nothing held, nothing that sets a status.
    const filed = (await store.listRecords({ limit: 200 }, { includeHeld: true })).filter((r) => r.title === "It held");
    expect(filed.map((r) => [r.kind, Boolean(r.held), r.setsStatus ?? null])).toEqual(Array(3).fill(["result", false, null]));
    expect((await svc.getCampaignView(null, "clouds"))?.campaign.status).toBe((await svc.getCampaignView(null, "tides"))?.campaign.status);
  });

  it("hands the ledger a plain member, never the account's own rights", async () => {
    const file = vi.spyOn(svc, "file");
    const create = vi.spyOn(svc, "createCampaign");
    const plain = { id: nora.id, username: "nora", userType: "human", role: "user", canRelease: false };
    for (const [i, rights] of ([{ role: "admin" }, { canRelease: true }, { canInvite: true }, { role: "admin", canRelease: true, canInvite: true }] as const).entries()) {
      Object.assign(nora, { role: "user", canRelease: false, canInvite: false }, rights);
      expect((await call("file", { record: rec() })).json.created).toBe(true);
      expect((await call("campaign.create", { campaign: { id: `sands${i}`, title: "Sands", summary: "", links: [] } })).json.created).toBe(true);
      expect(file.mock.calls.at(-1)![0]).toEqual(plain);
      expect(create.mock.calls.at(-1)![0]).toEqual(plain);
    }
    expect(file).toHaveBeenCalledTimes(4);
    expect(create).toHaveBeenCalledTimes(4);
  });

  it("a reference first used on the site is refused, and an old status decision is not applied again", async () => {
    nora.role = "admin";
    const admin = { id: nora.id, username: "nora", userType: "human" as const, role: "admin" as const, canRelease: false };
    const status = async () => (await svc.getCampaignView(null, "clouds"))?.campaign.status;
    const clientRef = ref();
    // On the site, as admin, with a reference in the builder's form: a decision that closes somebody else's project.
    await svc.file(admin, { campaignId: "clouds", kind: "decision", title: "Closed", setsStatus: "closed", clientRef }, "web");
    expect(await status()).toBe("closed");
    clock += 1000;
    await svc.file(admin, { campaignId: "clouds", kind: "decision", title: "Open again", setsStatus: "running" }, "web");
    expect(await status()).toBe("running");
    const before = await records();
    const r = await call("file", { record: rec({ campaignId: "clouds", clientRef }) });
    expect(r).toEqual({ status: 409, json: { error: "client_ref_reused", message: "This was already filed, with different text." } });
    expect(await status()).toBe("running");
    expect(await records()).toBe(before);
  });

  it("refuses unknown operations and fields", async () => {
    for (const [op, rest] of [["release", {}], ["me", { username: "omar" }], ["file", { record: rec({ held: true }) }],
      ["file", { record: rec({ setsStatus: "closed" }) }], ["file", { record: rec({ correctsId: "x" }) }], ["file", { record: rec({ kind: "decision" }) }],
      ["file", { record: rec({ kind: "note" }) }], ["file", { record: rec({ standing: "certified" }) }], ["file", { record: rec({ clientRef: "x" }) }],
      ["file", { record: rec({ evidence: Array(11).fill({ label: "a", url: "https://example.test" }) }) }],
      ["file", { record: rec({ evidence: [{ label: "a", url: "javascript:alert(1)" }] }) }]] as const) {
      const r = await call(op, rest);
      expect([op, r.status, r.json.error]).toEqual([op, 400, "invalid_input"]);
    }
  });

  it("limits writes per person", async () => {
    for (let i = 0; i < 60; i++) expect((await call("file", { record: rec() })).status).toBe(200);
    const r = await call("file", { record: rec() });
    expect([r.status, r.json.error]).toEqual([429, "rate_limited"]);
    expect(r.json.retryAfter).toBeGreaterThan(0);
    expect((await call("me")).status).toBe(200);
  });
});

describe("reading", () => {
  it("finds research projects, own ones first", async () => {
    expect((await call("campaigns", { q: "tides" })).json.campaigns.map((c: any) => c.id)).toEqual(["tides", "clouds"]);
    expect((await call("campaigns", { q: "CLOUD" })).json.campaigns.map((c: any) => c.id)).toEqual(["clouds"]);
    expect((await call("campaigns")).json.campaigns).toHaveLength(2);
  });

  it("shows records as a visitor sees them: never a held one", async () => {
    const actor = { id: nora.id, username: "nora", userType: "human" as const, role: "user" as const, canRelease: false };
    const open = await svc.file(actor, { campaignId: "tides", kind: "note", title: "Open", body: "x".repeat(400) }, "web");
    const held = await svc.file(actor, { campaignId: "tides", kind: "note", title: "SECRET", held: true }, "web");
    const r = await call("campaign", { campaignId: "tides" });
    expect(r.json).toMatchObject({ mine: true, truncated: false, campaign: { ownerUsername: "nora" } });
    expect(r.json.records.map((x: any) => x.title)).toEqual(["Open"]);
    expect(r.json.records[0].excerpt).toHaveLength(280);
    expect(r.json.records[0]).not.toHaveProperty("body");
    expect((await call("campaign", { campaignId: "clouds" })).json.mine).toBe(false);
    expect((await call("record", { recordId: open.record.id })).json.record.body).toHaveLength(400);
    expect((await call("record", { recordId: held.record.id })).json).toEqual({ error: "not_found" });
    expect((await call("campaign", { campaignId: "nothing" })).status).toBe(404);
  });

  it("says when there are more than 200 records", async () => {
    const actor = { id: nora.id, username: "nora", userType: "human" as const, role: "user" as const, canRelease: false };
    const add = () => { clock += 1; return svc.file(actor, { campaignId: "tides", kind: "note", title: "n" }, "web"); };
    for (let i = 0; i < 200; i++) await add();
    expect((await call("campaign", { campaignId: "tides" })).json.truncated).toBe(false);
    await add();
    const r = (await call("campaign", { campaignId: "tides" })).json;
    expect([r.records.length, r.truncated]).toEqual([200, true]);
  });
});

describe("filing", () => {
  it("files once under the person's own name, however often it is sent", async () => {
    const record = rec();
    const a = await call("file", { record });
    expect(a.json).toMatchObject({ created: true, record: { authorUsername: "nora", title: "It held", tier: null } });
    const spaced = { ...record, title: "  It held ", evidence: [{ ...record.evidence[0], label: " data.csv " }] };
    for (const r of [record, spaced]) {
      const b = await call("file", { record: r });
      expect([b.status, b.json.created, b.json.record.id]).toEqual([200, false, a.json.record.id]);
    }
    expect((await call("record", { recordId: a.json.record.id })).json.record.filedVia).toBe("builder");
    expect((await call("campaign", { campaignId: "tides" })).json.records).toHaveLength(1);
  });

  it("two at once with one reference give one record", async () => {
    const record = rec();
    const got = await Promise.all([call("file", { record }), call("file", { record })]);
    expect(new Set(got.map((g) => g.json.record.id)).size).toBe(1);
  });

  it("the same reference with other text shows what was filed", async () => {
    const record = rec();
    const a = await call("file", { record });
    for (const over of [{ title: "Other" }, { body: "Other" }, { standing: "unverified" }, { campaignId: "clouds" }, { evidence: [] },
      { evidence: [{ ...record.evidence[0], bytes: 13 }] }]) {
      const r = await call("file", { record: { ...record, ...over } });
      expect([r.status, r.json.error, r.json.record.id]).toEqual([409, "client_ref_reused", a.json.record.id]);
    }
  });

  it("does not show the earlier record when that one is held", async () => {
    const record = rec();
    await svc.file({ id: nora.id, username: "nora", userType: "human", role: "user", canRelease: false }, { ...record, title: "SECRET", held: true }, "web");
    const r = await call("file", { record });
    expect(r.status).toBe(409);
    expect(r.json).not.toHaveProperty("record");
    expect(JSON.stringify(r.json)).not.toContain("SECRET");
  });

  it("an unknown research project is not found", async () => {
    expect((await call("file", { record: rec({ campaignId: "nothing" }) })).json.error).toBe("not_found");
  });

  it("starts a research project once", async () => {
    const campaign = { id: "waves", title: "Waves", summary: "S", links: [{ label: "Site", url: "https://example.test" }] };
    expect((await call("campaign.create", { campaign })).json).toMatchObject({ created: true, campaign: { id: "waves", ownerUsername: "nora", status: "registered" } });
    const again = { ...campaign, title: " Waves ", links: [{ label: " Site ", url: "https://example.test" }] };
    expect((await call("campaign.create", { campaign: again })).json.created).toBe(false);
    for (const over of [{ title: "X" }, { summary: "" }, { links: [] }, { id: "clouds", title: "Clouds and TIDES", summary: "", links: [] }]) {
      expect((await call("campaign.create", { campaign: { ...campaign, ...over } })).json.error).toBe("campaign_id_taken");
    }
    expect((await call("campaign.create", { campaign: { ...campaign, ownerId: "x" } })).json.error).toBe("invalid_input");
  });

  it("logs who and what kind of call, never the text, secret or signature", async () => {
    await call("file", { record: rec({ title: "PRIVATE-TITLE", body: "PRIVATE-BODY" }) });
    expect(lines).toEqual(["[builder-door] file user=nora 200"]);
  });
});

describe("the name the person was shown (expectUsername)", () => {
  const waves = { id: "waves", title: "Waves", summary: "", links: [] };
  /** The person's id now opens omar's account: nora's is disconnected and omar's joined. */
  const moveToOmar = async () => { await db.store.unlink(nora.id, "sid"); expect(await db.store.join(NORA, [], omar.id)).toEqual({ ok: true }); };

  it("is required on both writing calls, and refused on the others", async () => {
    for (const [op, rest] of [["file", { record: rec(), expectUsername: null }], ["campaign.create", { campaign: waves, expectUsername: null }],
      ["file", { record: rec(), expectUsername: "" }], ["file", { record: rec(), expectUsername: 7 }], ["file", { record: rec(), expectUsername: "n".repeat(201) }],
      ["me", { expectUsername: "nora" }], ["campaigns", { expectUsername: "nora" }], ["campaign", { campaignId: "tides", expectUsername: "nora" }]] as const) {
      const r = await call(op, rest);
      expect([op, r.status, r.json.error]).toEqual([op, 400, "invalid_input"]);
    }
    expect(await records()).toBe(0);
    expect((await call("campaign", { campaignId: "waves" })).status).toBe(404);
  });

  it("another name than the account's files nothing: 409 account_changed", async () => {
    for (const expectUsername of ["omar", "Nora", "nora ", "nobody"]) {
      expect(await call("file", { record: rec(), expectUsername })).toEqual({ status: 409, json: { error: "account_changed" } });
      expect(await call("campaign.create", { campaign: waves, expectUsername })).toEqual({ status: 409, json: { error: "account_changed" } });
    }
    expect(await records()).toBe(0);
    expect((await call("campaign", { campaignId: "waves" })).status).toBe(404);
    expect(lines.filter((l) => l.startsWith("[builder-door]"))).toContain("[builder-door] file user=nora 409");
  });

  it("a retry of a filed record under another name is refused too, and shows nothing", async () => {
    const record = rec();
    expect((await call("file", { record })).json.created).toBe(true);
    expect(await call("file", { record, expectUsername: "omar" })).toEqual({ status: 409, json: { error: "account_changed" } });
    expect(await records()).toBe(1);
  });

  it("the person is joined to another account while the review is open: nothing is filed under the new name", async () => {
    const record = rec();
    await moveToOmar();
    expect((await call("me")).json.account.username).toBe("omar");
    expect(await call("file", { record })).toEqual({ status: 409, json: { error: "account_changed" } });
    expect(await call("campaign.create", { campaign: waves })).toEqual({ status: 409, json: { error: "account_changed" } });
    expect(await records()).toBe(0);
    // Shown the new name, and pressing again, they file as that account.
    expect((await call("file", { record, expectUsername: "omar" })).json).toMatchObject({ created: true, record: { authorUsername: "omar" } });
  });

  it("a join that lands after the door's first look, and before the write, is still caught", async () => {
    afterFirstLook = moveToOmar;
    expect(await call("file", { record: rec() })).toEqual({ status: 409, json: { error: "account_changed" } });
    expect(await records()).toBe(0);
    // The other way round: the first look saw the old account, the name sent is the new one.
    await db.store.unlink(omar.id, "sid");
    await db.store.join(NORA, [], nora.id);
    afterFirstLook = moveToOmar;
    expect((await call("file", { record: rec(), expectUsername: "omar" })).json).toMatchObject({ created: true, record: { authorUsername: "omar" } });
  });

  it("a join that starts while the record is being written waits until it is written", async () => {
    const order: string[] = [];
    let letGo!: () => void;
    const held = new Promise<void>((r) => { letGo = r; });
    const insert = store.insertRecord.bind(store);
    let started!: () => void;
    const writing = new Promise<void>((r) => { started = r; });
    vi.spyOn(store, "insertRecord").mockImplementation(async (...a) => { started(); await held; const r = await insert(...a); order.push("written"); return r; });
    const filing = call("file", { record: rec() });
    await writing;
    const joining = moveToOmar().then(() => { order.push("joined"); });
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual([]);
    letGo();
    expect((await filing).json).toMatchObject({ created: true, record: { authorUsername: "nora" } });
    await joining;
    expect(order).toEqual(["written", "joined"]);
  });

  it("an account disconnected or turned into an agent after the first look is refused at the write; one given admin rights files as a plain member", async () => {
    afterFirstLook = () => db.store.unlink(nora.id, "sid");
    expect(await call("file", { record: rec() })).toEqual({ status: 404, json: { error: "no_account" } });
    await db.store.join(NORA, [], nora.id);
    afterFirstLook = async () => { nora.userType = "agent"; };
    expect(await call("file", { record: rec() })).toEqual({ status: 403, json: { error: "account_not_human" } });
    nora.userType = "human";
    expect(await records()).toBe(0);
    afterFirstLook = async () => { nora.role = "admin"; };
    expect((await call("file", { record: rec() })).json).toMatchObject({ created: true, record: { authorUsername: "nora" } });
    expect(await records()).toBe(1);
  });
});

describe("where it is mounted (server/index.ts)", () => {
  it("after the JSON reader and before the limiters, session and request log", () => {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const at = (s: string) => { const i = src.indexOf(s); expect(i, s).toBeGreaterThan(0); return i; };
    const door = at('app.post("/api/builder-door"');
    expect(at("app.use(express.json(")).toBeLessThan(door);
    expect(src).toContain("write: drizzleDoorWrite(db, ledgerService)");
    for (const later of ['app.use("/api", apiLimiter)', "app.use(session(", "app.use(loadUser)", "app.use(agentKeyAuth(", "app.use(guardMutations)", "app.use(apiLogger("]) {
      expect(at(later)).toBeGreaterThan(door);
    }
    expect(src).toContain("app.use(AUTH_ATTEMPT_PATHS, createAuthLimiter())");
    expect(src).not.toContain('app.use("/api/auth",');
  });
});
