import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import session from "express-session";
import bcrypt from "bcryptjs";

const storageMock = vi.hoisted(() => ({ getUser: vi.fn(), getUserByUsername: vi.fn(), getAllUsers: vi.fn(), createUser: vi.fn() }));
vi.mock("../storage", () => ({ storage: storageMock }));

import { AUTH_ATTEMPT_PATHS, createAuthLimiter } from "../middleware/api-limiter";
import { apiLogger } from "../middleware/api-logger";
import { guardMutations, loadUser } from "../middleware/auth";
import { HttpSpaceChildClient } from "../services/space-child/client";
import { MemoryLinkDb } from "../services/space-child/memory-links";
import { PendingSignIns } from "../services/space-child/pending";
import { serve } from "../test-utils/serve";
import { loginHandler } from "./login";
import { registerHandler } from "./register";
import { createSpaceChildRouter, safeReturn } from "./space-child";

const NORA_PROOF = "a".repeat(64);
const OMAR_PROOF = "b".repeat(64);
const hash = (p: string) => bcrypt.hashSync(p, 4);

/** The made-up sign-in service: each code opens once, for one person. */
class Provider {
  people = new Map<string, any>();
  tokenStatus = 200;
  tokenUserId: string | null = null;
  calls: Array<{ url: string; body: any }> = [];
  code(id: string, over: Record<string, unknown> = {}): string {
    const code = `code-${id}-${this.people.size}`;
    this.people.set(code, { id, email: `${id.toLowerCase()}@example.test`, emailVerified: true, displayName: `Person ${id}`, mergedIds: [], ...over });
    return code;
  }
  fetch = async (input: any, init: any = {}): Promise<Response> => {
    const url = String(input);
    const body = init.body ? JSON.parse(init.body) : null;
    this.calls.push({ url, body });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (url.endsWith("/sso/token")) {
      if (this.tokenStatus !== 200) return json(this.tokenStatus, {});
      const p = this.people.get(body.code);
      if (!p || p.used || body.subdomain !== "spacechild-collective") return json(401, { error: "no" });
      p.used = true;
      return json(200, { access_token: `TOKEN-${body.code}`, refresh_token: "REFRESH", user: { id: this.tokenUserId ?? p.id } });
    }
    const p = this.people.get(String(init.headers.Authorization).replace("Bearer TOKEN-", ""));
    const { used: _used, ...profile } = p;
    return json(200, profile);
  };
}

class Browser {
  cookie = "";
  constructor(private readonly base: string) {}
  async go(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(this.base + path, {
      method, redirect: "manual",
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie().find((c) => c.startsWith("connect.sid="));
    if (set) this.cookie = set.split(";")[0];
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* a redirect */ }
    return { status: res.status, to: res.headers.get("location") ?? "", json, headers: res.headers };
  }
  get(path: string) { return this.go("GET", path); }
  post(path: string, body: unknown = {}) { return this.go("POST", path, body); }
  login(username: string, zkProof: string) { return this.post("/api/auth/login", { username, zkProof }); }
  async me() { return (await this.get("/api/auth/me")).json?.user?.username ?? null; }
  async start(query = "") {
    const r = await this.get(`/api/auth/space-child/start${query}`);
    const callback = new URL(r.to, this.base).searchParams.get("callback");
    return { ...r, state: callback ? new URL(callback).searchParams.get("state")! : "" };
  }
  callback(state: string, code?: string) {
    return this.get(`/sso/callback?state=${state}${code ? `&code=${code}` : ""}&subdomain=spacechild-collective`);
  }
  async signIn(code: string, query = "") { return this.callback((await this.start(query)).state, code); }
}

const S = "/api/auth/space-child";
let db: MemoryLinkDb;
let provider: Provider;
let lines: string[];
let clock: number;
let sessions: session.MemoryStore;
let srv: { base: string; close(): Promise<void> };

beforeEach(async () => {
  db = new MemoryLinkDb();
  provider = new Provider();
  lines = [];
  clock = Date.now();
  sessions = new session.MemoryStore();
  storageMock.getUser.mockImplementation(async (id: string) => db.users.get(id));
  storageMock.getUserByUsername.mockImplementation(async (n: string) => [...db.users.values()].find((u) => u.username === n));
  storageMock.getAllUsers.mockImplementation(async () => [...db.users.values()]);
  storageMock.createUser.mockImplementation(async (u: any) => db.addUser(u));
  for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => { lines.push(a.join(" ")); });

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(AUTH_ATTEMPT_PATHS, createAuthLimiter());
  app.use(session({ secret: "test", resave: false, saveUninitialized: false, store: sessions }));
  app.use(loadUser, guardMutations, apiLogger((l) => lines.push(l)));
  app.post("/api/auth/register", registerHandler);
  app.post("/api/auth/login", loginHandler);
  app.get("/api/auth/me", (req, res) => { if (req.user) res.json({ user: { username: req.user.username } }); else res.status(401).json({}); });
  app.post("/api/auth/logout", (req, res) => { req.session.destroy(() => res.json({})); });
  app.use(createSpaceChildRouter({
    links: db.store, users: storageMock as any, client: new HttpSpaceChildClient(provider.fetch as typeof fetch),
    pending: new PendingSignIns(() => clock), now: () => clock,
  }));
  srv = await serve(app);
});
afterEach(async () => { await srv.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const browser = () => new Browser(srv.base);
const nora = () => db.addUser({ username: "nora", zkpCommitment: hash(NORA_PROOF) });

describe("starting", () => {
  it("sends the person to the sign-in service with a state of their own", async () => {
    const r = await browser().start("?return=/projects");
    expect(r.status).toBe(302);
    expect(r.to).toMatch(/^https:\/\/spacechild\.love\/api\/space-child-auth\/sso\/authorize\?subdomain=spacechild-collective&callback=https%3A%2F%2F/);
    expect(new URL(r.to).searchParams.get("callback")).toMatch(/^https:\/\/research\.spacechild\.love\/sso\/callback\?state=[0-9a-f]{64}$/);
    expect((await browser().start()).state).not.toBe(r.state);
  });

  it("?switch=1 goes to the page that always asks who is signing in", async () => {
    expect((await browser().start("?switch=1")).to).toContain("/sso/login?");
  });

  it("join needs someone signed in here, and off means off", async () => {
    expect((await browser().start("?intent=join")).to).toBe("/auth");
    vi.stubEnv("SPACE_CHILD_SIGNIN", "off");
    expect((await browser().start()).to).toBe("/auth?sso=off");
    expect((await browser().get("/api/auth/options")).json).toEqual({ spaceChild: false, passwordSignup: true });
  });

  it("only returns to a path on this site", () => {
    expect(safeReturn("/projects?x=1")).toBe("/projects?x=1");
    for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "/a\\b", "/\t/evil.test", "", undefined, ["/a"], `/${"a".repeat(200)}`]) {
      expect(safeReturn(bad)).toBe("/");
    }
  });

  it("over the limit it says busy, in the browser", async () => {
    const b = browser();
    for (let i = 0; i < 30; i++) await b.start();
    expect((await b.start()).to).toBe("/auth?sso=busy");
  });
});

describe("coming back", () => {
  it("refuses a wrong, missing, late, reused or somebody else's state, without asking the service", async () => {
    const b = browser();
    const { state } = await b.start();
    expect((await browser().callback(state, provider.code("A"))).to).toBe("/auth?sso=expired");
    expect((await b.callback("0".repeat(64), "x")).to).toBe("/auth?sso=expired");
    // A wrong try used it up.
    expect((await b.callback(state, "x")).to).toBe("/auth?sso=expired");
    expect((await b.get("/sso/callback?code=x")).to).toBe("/auth?sso=expired");
    const late = await b.start();
    clock += 10 * 60 * 1000 + 1;
    expect((await b.callback(late.state, "x")).to).toBe("/auth?sso=expired");
    expect(provider.calls).toHaveLength(0);
  });

  it("tells apart declined, used code, busy, unverified and a mismatched profile", async () => {
    const b = browser();
    expect((await b.callback((await b.start()).state)).to).toBe("/auth?sso=declined");
    expect((await b.signIn("no-such-code")).to).toBe("/auth?sso=expired");
    provider.tokenStatus = 503;
    expect((await b.signIn(provider.code("A"))).to).toBe("/auth?sso=busy");
    provider.tokenStatus = 200;
    expect((await b.signIn(provider.code("A", { emailVerified: false }))).to).toBe("/auth?sso=unverified");
    provider.tokenUserId = "SOMEONE-ELSE";
    expect((await b.signIn(provider.code("A"))).to).toBe("/auth?sso=failed");
    expect(await b.me()).toBeNull();
  });

  it("is never stored by a cache and leaks no address in a referrer", async () => {
    const r = await browser().callback("x", "y");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("signs a joined person in with a new session, and returns where they were", async () => {
    await db.store.join("A", [], nora().id);
    const b = browser();
    const { state } = await b.start("?return=/projects");
    const before = b.cookie;
    expect((await b.callback(state, provider.code("A"))).to).toBe("/projects");
    expect(b.cookie).not.toBe(before);
    expect(await b.me()).toBe("nora");
  });

  it("never signs anyone in to an agent account, even one turned agent after joining", async () => {
    const u = nora();
    await db.store.join("A", [], u.id);
    u.userType = "agent";
    const b = browser();
    expect((await b.signIn(provider.code("A"))).to).toBe("/auth?sso=agent");
    expect(await b.me()).toBeNull();
  });

  it("never signs anyone in to an account with admin, release or invite rights, even ones given after joining", async () => {
    const u = nora();
    await db.store.join("A", [], u.id);
    for (const rights of [{ role: "admin" }, { canRelease: true }, { canInvite: true }] as const) {
      Object.assign(u, { role: "user", canRelease: false, canInvite: false }, rights);
      const b = browser();
      expect((await b.signIn(provider.code("A"))).to).toBe("/auth?sso=privileged");
      // Nor through another Space Child account merged with the joined one.
      expect((await b.signIn(provider.code("B", { mergedIds: ["A"] }))).to).toBe("/auth?sso=privileged");
      expect(await b.me()).toBeNull();
    }
    // The password still opens it.
    expect((await browser().login("nora", NORA_PROOF)).status).toBe(200);
  });

  it("looks at the account's rights once more, fresh, right before the session: whatever the link lookup answered", async () => {
    const u = nora();
    await db.store.join("A", [], u.id);
    const resolve = vi.spyOn(db.store, "resolve");
    for (const rights of [{ role: "admin" }, { canRelease: true }, { canInvite: true }, { userType: "agent" }] as const) {
      // The lookup answers with the account as it was a moment ago, a plain member; it has just been given rights.
      const stale = { ...u, userType: "human", role: "user", canRelease: false, canInvite: false };
      resolve.mockResolvedValueOnce({ kind: "account", user: stale, displaced: [] });
      Object.assign(u, { userType: "human", role: "user", canRelease: false, canInvite: false }, rights);
      const b = browser();
      expect((await b.signIn(provider.code("A"))).to).toBe(`/auth?sso=${"userType" in rights ? "agent" : "privileged"}`);
      expect(await b.me()).toBeNull();
    }
    // And a lookup that wrongly hands back an account with rights opens nothing either.
    Object.assign(u, { userType: "human", role: "admin" });
    resolve.mockResolvedValueOnce({ kind: "account", user: { ...u }, displaced: [] });
    const b = browser();
    expect((await b.signIn(provider.code("A"))).to).toBe("/auth?sso=privileged");
    expect(await b.me()).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(5);
  });

  it("Connect from an account with rights, when the same Space Child person also opens a plain account: nothing moves", async () => {
    const q = "?intent=join&return=/settings";
    for (const bossFirst of [true, false]) {
      db.users.clear(); db.links.clear();
      const boss = db.addUser({ username: "boss", zkpCommitment: hash(NORA_PROOF), role: "admin" });
      const plain = db.addUser({ username: "plain" });
      if (bossFirst) await db.store.join("Q", [], boss.id);
      await db.store.join("M", [], plain.id);
      if (!bossFirst) await db.store.join("Q", [], boss.id);
      const s = browser();
      await s.login("boss", NORA_PROOF);
      expect((await s.signIn(provider.code("R", { mergedIds: ["Q", "M"] }), q)).to).toBe("/settings?sso=other_account");
      expect(await s.me()).toBe("boss");
      expect([db.links.get("Q")?.userId, db.links.get("M")?.userId, db.links.has("R")]).toEqual([boss.id, plain.id, false]);
      expect([db.links.get("Q")?.mergedInto, db.links.get("M")?.mergedInto]).toEqual([null, null]);
      // The plain account is still opened by its own Space Child id.
      const p = browser();
      expect((await p.signIn(provider.code("M"))).to).toBe("/");
      expect(await p.me()).toBe("plain");
    }
  });

  it("follows a merge and names the other account once", async () => {
    await db.store.join("A", [], nora().id);
    await db.store.join("B", [], db.addUser({ username: "omar" }).id);
    const b = browser();
    expect((await b.signIn(provider.code("C", { mergedIds: ["A", "B", "bad id!"] }))).to).toBe("/settings");
    expect((await b.get(`${S}/status`)).json).toMatchObject({ connected: true, otherAccount: "omar" });
    expect((await b.get(`${S}/status`)).json).toMatchObject({ connected: true, otherAccount: null });
  });
});

describe("a new visitor", () => {
  const waiting = async (id = "A") => { const b = browser(); expect((await b.signIn(provider.code(id), "?return=/projects")).to).toBe("/welcome"); return b; };

  it("sees whose account it is, then makes one: a plain member, even on an empty site", async () => {
    const b = await waiting();
    expect((await b.get(`${S}/pending`)).json).toEqual({ displayName: "Person A", email: "a@example.test", intent: "signin", username: null, returnTo: "/projects" });
    const r = await b.post(`${S}/create`, { username: "cleo" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ returnTo: "/projects", user: { username: "cleo", role: "user", userType: "human", canRelease: false, canInvite: false } });
    expect(JSON.stringify(r.json)).not.toContain("zkp");
    expect(await b.me()).toBe("cleo");
    expect((await b.post(`${S}/create`, { username: "again" })).status).toBe(410);
    expect(await (async () => { const c = browser(); await c.signIn(provider.code("A")); return c.me(); })()).toBe("cleo");
  });

  it("does not publish the Space Child name: the new account shows the username unless the person sends another name", async () => {
    const a = await (await waiting("A")).post(`${S}/create`, { username: "moss-fan" });
    expect(a.json.user.displayName).toBe("moss-fan");
    expect(JSON.stringify([...db.users.values()])).not.toContain("Person A");
    const b = await (await waiting("B")).post(`${S}/create`, { username: "fern-fan", displayName: "Fern" });
    expect(b.json.user.displayName).toBe("Fern");
  });

  it("cannot choose a role, a bad name or a taken one", async () => {
    nora();
    const b = await waiting();
    expect((await b.post(`${S}/create`, { username: "cleo", role: "admin" })).status).toBe(400);
    expect((await b.post(`${S}/create`, { username: "x y" })).status).toBe(400);
    expect((await b.post(`${S}/create`, { username: "NORA" })).json.error).toBe("username_taken");
    expect((await b.post(`${S}/create`, { username: "cleo" })).status).toBe(201);
  });

  it("two presses at once make one account", async () => {
    const b = await waiting();
    const got = await Promise.all([b.post(`${S}/create`, { username: "one" }), b.post(`${S}/create`, { username: "two" })]);
    expect(got.filter((g) => g.status === 201)).toHaveLength(1);
    expect(db.users.size).toBe(1);
  });

  it("joins an old account with its password; nothing about the account changes", async () => {
    const u = nora();
    const before = { ...u };
    const b = await waiting();
    expect((await b.post(`${S}/join`, { username: "nora", zkProof: OMAR_PROOF })).json.error).toBe("wrong_details");
    expect((await b.post(`${S}/join`, { username: "nobody", zkProof: NORA_PROOF })).json.error).toBe("wrong_details");
    expect((await b.post(`${S}/join`, { username: "nora", zkProof: NORA_PROOF })).status).toBe(200);
    expect(await b.me()).toBe("nora");
    expect(db.users.get(u.id)).toEqual(before);
    expect((await browser().login("nora", NORA_PROOF)).status).toBe(200);
  });

  it("joins an account with admin, release or invite rights with its password; Space Child alone still never opens it", async () => {
    for (const [i, rights] of ([{ role: "admin" }, { canRelease: true }, { canInvite: true }] as const).entries()) {
      const boss = db.addUser({ username: `boss${i}`, zkpCommitment: hash(NORA_PROOF), ...rights });
      const b = await waiting(`P${i}`);
      // The password comes first: a wrong one learns nothing about the account.
      expect((await b.post(`${S}/join`, { username: `boss${i}`, zkProof: OMAR_PROOF })).json.error).toBe("wrong_details");
      expect(db.links.size).toBe(i * 3);
      // Joined, and signed in: the password was entered just now.
      expect((await b.post(`${S}/join`, { username: `boss${i}`, zkProof: NORA_PROOF })).status).toBe(200);
      expect(await b.me()).toBe(`boss${i}`);
      expect(db.links.get(`P${i}`)?.userId).toBe(boss.id);
      // From then on Space Child alone opens no session in it.
      const c = browser();
      expect((await c.signIn(provider.code(`P${i}`))).to).toBe("/auth?sso=privileged");
      expect(await c.me()).toBeNull();

      // Connect in Settings, signed in with the password: the same join page, and the password once more.
      const chief = db.addUser({ username: `chief${i}`, zkpCommitment: hash(NORA_PROOF), ...rights });
      const s = browser();
      await s.login(`chief${i}`, NORA_PROOF);
      const q = "?intent=join&return=/settings";
      expect((await s.signIn(provider.code(`Q${i}`), q)).to).toBe("/welcome");
      expect((await s.get(`${S}/pending`)).json).toMatchObject({ intent: "join", username: `chief${i}` });
      expect((await s.post(`${S}/join`, { username: `chief${i}`, zkProof: NORA_PROOF })).status).toBe(200);
      expect((await s.get(`${S}/status`)).json).toMatchObject({ connected: true, siteSignIn: false });
      // Connect again says so; a Space Child account merged with the joined one is followed for its holder only.
      expect((await s.signIn(provider.code(`Q${i}`), q)).to).toBe("/settings?sso=joined");
      expect((await browser().signIn(provider.code(`R${i}`, { mergedIds: [`Q${i}`] }))).to).toBe("/auth?sso=privileged");
      expect(db.links.has(`R${i}`)).toBe(false);
      expect((await s.signIn(provider.code(`R${i}`, { mergedIds: [`Q${i}`] }), q)).to).toBe("/settings?sso=joined");
      expect(db.links.get(`R${i}`)?.userId).toBe(chief.id);
      expect(await s.me()).toBe(`chief${i}`);
      // Somebody else, signed in to their own account, connecting with that person: told it opens another account.
      const o = browser();
      db.addUser({ username: `plain${i}`, zkpCommitment: hash(OMAR_PROOF) });
      await o.login(`plain${i}`, OMAR_PROOF);
      expect((await o.signIn(provider.code(`R${i}`), q)).to).toBe("/settings?sso=other_account");
      expect(await o.me()).toBe(`plain${i}`);
      expect((await browser().signIn(provider.code(`R${i}`))).to).toBe("/auth?sso=privileged");
    }
  });

  it("cannot join an agent account or one joined to somebody else", async () => {
    db.addUser({ username: "bot", userType: "agent", zkpCommitment: hash(OMAR_PROOF) });
    await db.store.join("Z", [], nora().id);
    const b = await waiting();
    expect((await b.post(`${S}/join`, { username: "bot", zkProof: OMAR_PROOF })).json.error).toBe("agent_account");
    expect((await b.post(`${S}/join`, { username: "nora", zkProof: NORA_PROOF })).json.error).toBe("account_linked");
    expect(db.links.size).toBe(1);
  });

  it("the page expires after 15 minutes, and after cancel", async () => {
    const b = await waiting();
    clock += 15 * 60 * 1000 + 1;
    expect((await b.get(`${S}/pending`)).status).toBe(404);
    expect((await b.post(`${S}/create`, { username: "cleo" })).json.error).toBe("pending_expired");
    const c = await waiting();
    await c.post(`${S}/cancel`);
    expect((await c.post(`${S}/create`, { username: "cleo" })).status).toBe(410);
  });

  it("refuses a plain form, which another site could send", async () => {
    const b = await waiting();
    const res = await fetch(`${srv.base}${S}/create`, {
      method: "POST", headers: { cookie: b.cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: "username=evil",
    });
    expect(res.status).toBe(415);
    expect(db.users.size).toBe(0);
  });

  it("the address is in no session and no log; nor is a token or a code", async () => {
    const b = await waiting();
    await b.get(`${S}/pending`);
    await b.post(`${S}/create`, { username: "cleo" });
    const c = await waiting("B");
    await c.get(`${S}/pending`);
    const kept = JSON.stringify(await new Promise((ok) => sessions.all!((_e, s) => ok(s)))) + lines.join("\n") + JSON.stringify([...db.users.values()]);
    expect(lines.some((l) => l.includes("/pending 200"))).toBe(true);
    for (const secret of ["example.test", "TOKEN-", "REFRESH", "code-"]) expect(kept).not.toContain(secret);
  });
});

describe("someone already signed in here", () => {
  it("gets the join page for that account, not a new one, and must enter that password", async () => {
    nora();
    db.addUser({ username: "omar", zkpCommitment: hash(OMAR_PROOF) });
    const b = browser();
    await b.login("nora", NORA_PROOF);
    expect((await b.signIn(provider.code("A"))).to).toBe("/welcome");
    expect((await b.get(`${S}/pending`)).json).toMatchObject({ intent: "join", username: "nora", email: "a@example.test" });
    expect((await b.post(`${S}/join`, { username: "omar", zkProof: OMAR_PROOF })).status).toBe(401);
    expect((await b.post(`${S}/join`, { username: "nora", zkProof: NORA_PROOF })).status).toBe(200);
    expect((await b.get(`${S}/status`)).json.connected).toBe(true);
  });

  it("Connect: same account, another account, already joined", async () => {
    await db.store.join("A", [], nora().id);
    await db.store.join("B", [], db.addUser({ username: "omar" }).id);
    const b = browser();
    await b.login("nora", NORA_PROOF);
    const q = "?intent=join&return=/settings";
    expect((await b.signIn(provider.code("A"), q)).to).toBe("/settings?sso=joined");
    expect((await b.signIn(provider.code("B"), q)).to).toBe("/settings?sso=other_account");
    expect((await b.signIn(provider.code("NEW"), q)).to).toBe("/settings?sso=account_linked");
    expect(await b.me()).toBe("nora");
    // The plain sign-in button instead: a different person, so nora is signed out first.
    expect((await b.signIn(provider.code("NEW"))).to).toBe("/welcome");
    expect(await b.me()).toBeNull();
    expect((await b.get(`${S}/pending`)).json.intent).toBe("signin");
  });

  it("a sign-in left waiting by one person is no use to the next one at the same browser", async () => {
    nora();
    const b = browser();
    await b.signIn(provider.code("A"));
    await b.login("nora", NORA_PROOF);
    expect((await b.get(`${S}/pending`)).status).toBe(404);
    expect((await b.post(`${S}/join`, { username: "nora", zkProof: NORA_PROOF })).status).toBe(410);
    expect(db.links.size).toBe(0);
  });

  it("disconnects with the password only, and ends the other sessions", async () => {
    const u = nora();
    await db.store.join("B", ["A"], u.id);
    const b = browser();
    await b.signIn(provider.code("B"));
    expect((await b.post(`${S}/unlink`, { zkProof: OMAR_PROOF })).json.error).toBe("wrong_details");
    expect(db.links.size).toBe(2);
    expect((await b.post(`${S}/unlink`, { zkProof: NORA_PROOF })).json).toEqual({ ok: true });
    expect(db.links.size).toBe(0);
    expect(db.endedSessions).toEqual([{ userId: u.id, keepSid: decodeURIComponent(b.cookie).replace("connect.sid=s:", "").split(".")[0] }]);
    expect((await browser().post(`${S}/unlink`, { zkProof: NORA_PROOF })).status).toBe(401);
  });
});

describe("the old way in", () => {
  it("PASSWORD_SIGNUP=off closes sign-up only", async () => {
    nora();
    vi.stubEnv("PASSWORD_SIGNUP", "off");
    const b = browser();
    const r = await b.post("/api/auth/register", { username: "late", displayName: "Late", zkProof: OMAR_PROOF });
    expect([r.status, r.json.error]).toEqual([403, "signup_closed"]);
    expect((await b.login("nora", NORA_PROOF)).status).toBe(200);
  });

  it("asking who you are 40 times does not use up sign-in tries; 30 tries do", async () => {
    nora();
    const b = browser();
    for (let i = 0; i < 40; i++) await b.get("/api/auth/me");
    expect((await b.login("nora", NORA_PROOF)).status).toBe(200);
    for (let i = 0; i < 29; i++) await b.post(`${S}/join`, {});
    expect((await b.login("nora", NORA_PROOF)).status).toBe(429);
    expect((await b.get("/api/auth/me")).status).toBe(200);
  });
});

describe("waiting sign-ins", () => {
  it("keeps the newest 1000", () => {
    const p = new PendingSignIns(() => 0, 2);
    const one = { scUserId: "A", mergedIds: [], displayName: null, email: "a@example.test", intent: "signin" as const, boundUserId: null, returnTo: "/" };
    const ids = [p.add(one), p.add(one), p.add(one)];
    expect(ids.map((i) => Boolean(p.get(i)))).toEqual([false, true, true]);
  });
});
