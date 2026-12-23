import { describe, expect, it } from "vitest";
import type { InsertUser, SpaceChildLink, User } from "@shared/schema";
import type { SpaceChildLinks } from "./links";

export interface LinkFixture {
  links: SpaceChildLinks;
  addUser(username: string, over?: Partial<User>): Promise<User>;
  change(id: string, over: Partial<Pick<User, "userType" | "role" | "canRelease" | "canInvite">>): Promise<void>;
  rows(): Promise<SpaceChildLink[]>;
  hasUser(username: string): Promise<boolean>;
}

const member = (username: string) => ({
  username, displayName: username, zkpCommitment: "x", userType: "human", role: "user", canRelease: false, canInvite: false, bio: null, researchInterests: [],
}) as InsertUser;

/** The same rules for every store: Postgres and the in-memory one the route tests use. */
export function describeLinksContract(name: string, make: () => Promise<LinkFixture>): void {
  describe(`Space Child links (${name})`, () => {
    const account = async (f: LinkFixture, id: string, merged: string[] = []) => {
      const r = await f.links.resolve(id, merged);
      return r.kind === "account" ? r.user.username : r.kind;
    };
    const row = async (f: LinkFixture, id: string) => (await f.rows()).find((r) => r.scUserId === id);

    it("an unknown person has no account, and looking changes nothing", async () => {
      const f = await make();
      expect(await account(f, "A", ["old"])).toBe("none");
      expect(await f.rows()).toHaveLength(0);
    });

    it("joins an account and finds it again", async () => {
      const f = await make();
      const u = await f.addUser("nora");
      expect(await f.links.join("A", [], u.id)).toEqual({ ok: true });
      expect(await account(f, "A")).toBe("nora");
      expect((await f.links.accountFor("A"))?.id).toBe(u.id);
      expect((await f.links.currentLink(u.id))?.scUserId).toBe("A");
      expect((await row(f, "A"))?.lastSeenAt).toBeTruthy();
    });

    it("one account a person, one person an account", async () => {
      const f = await make();
      const [u, v] = [await f.addUser("nora"), await f.addUser("omar")];
      await f.links.join("A", [], u.id);
      expect(await f.links.join("A", [], v.id)).toEqual({ ok: false, reason: "already_linked" });
      expect(await f.links.join("B", [], u.id)).toEqual({ ok: false, reason: "account_linked" });
      expect(await f.links.create("A", [], member("third"))).toEqual({ ok: false, reason: "already_linked" });
      expect(await f.hasUser("third")).toBe(false);
    });

    it("A into B into C, with a sign-in after each: always the same account", async () => {
      const f = await make();
      const u = await f.addUser("nora");
      await f.links.join("A", [], u.id);
      expect(await account(f, "B", ["A"])).toBe("nora");
      expect(await account(f, "C", ["A", "B"])).toBe("nora");
      expect(await account(f, "C", ["A", "B"])).toBe("nora");
      for (const id of ["A", "B", "C"]) expect((await f.links.accountFor(id))?.username).toBe("nora");
      expect(await account(f, "A")).toBe("nora");
      expect((await f.rows()).filter((r) => !r.mergedInto).map((r) => r.scUserId)).toEqual(["C"]);
    });

    it("two merged ids with different accounts: the older join wins, the other account is named and kept", async () => {
      const f = await make();
      const [u, v] = [await f.addUser("nora"), await f.addUser("omar")];
      await f.links.join("A", [], u.id);
      await f.links.join("B", [], v.id);
      const r = await f.links.resolve("C", ["B", "A"]);
      expect(r.kind === "account" && [r.user.username, r.displaced.map((d) => d.username)]).toEqual(["nora", ["omar"]]);
      expect((await row(f, "B"))?.previousUserId).toBe(v.id);
      expect((await f.links.accountFor("B"))?.username).toBe("nora");
      expect(await f.hasUser("omar")).toBe(true);
      const again = await f.links.resolve("C", ["B", "A"]);
      expect(again.kind === "account" && again.displaced).toEqual([]);
      expect((await row(f, "B"))?.previousUserId).toBe(v.id);
    });

    it("a person who already has an account keeps it when another is merged in", async () => {
      const f = await make();
      const [u, v] = [await f.addUser("nora"), await f.addUser("omar")];
      await f.links.join("OLD", [], v.id);
      await f.links.join("A", [], u.id);
      const r = await f.links.resolve("A", ["OLD"]);
      expect(r.kind === "account" && [r.user.username, r.displaced.map((d) => d.username)]).toEqual(["nora", ["omar"]]);
    });

    it("makes an account, and its older ids open it too", async () => {
      const f = await make();
      const made = await f.links.create("C", ["A", "B"], member("cleo"));
      expect(made.ok && [made.user.username, made.user.role, made.user.userType]).toEqual(["cleo", "user", "human"]);
      for (const id of ["A", "B", "C"]) expect((await f.links.accountFor(id))?.username).toBe("cleo");
    });

    it("a taken name, in any case, leaves nothing behind", async () => {
      const f = await make();
      await f.addUser("Nora");
      expect(await f.links.create("A", [], member("nora"))).toEqual({ ok: false, reason: "username_taken" });
      expect(await f.rows()).toHaveLength(0);
    });

    it("two creates at once for one person make one account", async () => {
      const f = await make();
      const got = await Promise.all([f.links.create("A", [], member("one")), f.links.create("A", [], member("two"))]);
      expect(got.filter((g) => g.ok)).toHaveLength(1);
      expect(got.find((g) => !g.ok)).toEqual({ ok: false, reason: "already_linked" });
      expect([await f.hasUser("one"), await f.hasUser("two")].filter(Boolean)).toHaveLength(1);
    });

    it("two people joining one account at once: one wins", async () => {
      const f = await make();
      const u = await f.addUser("nora");
      const got = await Promise.all([f.links.join("A", [], u.id), f.links.join("B", [], u.id)]);
      expect(got.map((g) => g.ok).sort()).toEqual([false, true]);
    });

    it("never opens or joins an agent account", async () => {
      const f = await make();
      const bot = await f.addUser("bot", { userType: "agent" });
      expect(await f.links.join("A", [], bot.id)).toEqual({ ok: false, reason: "agent_account" });
      const u = await f.addUser("nora");
      await f.links.join("A", [], u.id);
      await f.change(u.id, { userType: "agent" });
      expect(await account(f, "A")).toBe("agent");
      expect(await account(f, "B", ["A"])).toBe("agent");
      expect(await f.links.create("B", ["A"], member("new"))).toEqual({ ok: false, reason: "agent_account" });
      expect(await f.rows()).toHaveLength(1);
    });

    it("joins an account with admin, release or invite rights, but sign-in never opens it, whenever it got them", async () => {
      const f = await make();
      for (const [i, rights] of ([{ role: "admin" }, { canRelease: true }, { canInvite: true }] as const).entries()) {
        const boss = await f.addUser(`boss${i}`, rights);
        expect(await f.links.join("A", [], boss.id)).toEqual({ ok: true });
        expect((await f.links.accountFor("A"))?.username).toBe(`boss${i}`);
        expect((await f.links.currentLink(boss.id))?.scUserId).toBe("A");
        // Sign-in does not open it, nor through a Space Child account merged into another one later, and looking changes nothing.
        expect(await account(f, "A")).toBe("privileged");
        expect(await account(f, "B", ["A"])).toBe("privileged");
        expect(await f.links.create("B", ["A"], member(`new${i}`))).toEqual({ ok: false, reason: "privileged_account" });
        expect(await f.hasUser(`new${i}`)).toBe(false);
        expect(await f.rows()).toHaveLength(1);
        // One account a person still: nobody else joins that person, and the account joins nobody else.
        const other = await f.addUser(`other${i}`);
        expect(await f.links.join("A", [], other.id)).toEqual({ ok: false, reason: "privileged_account" });
        expect(await f.links.join("Z", [], boss.id)).toEqual({ ok: false, reason: "account_linked" });
        // Only the holder, already signed in to that account, is shown it; a merged id is then followed.
        expect((await f.links.resolve("B", ["A"], other.id)).kind).toBe("privileged");
        expect(await f.rows()).toHaveLength(1);
        const own = await f.links.resolve("B", ["A"], boss.id);
        expect(own.kind === "account" && own.user.username).toBe(`boss${i}`);
        for (const id of ["A", "B"]) expect((await f.links.accountFor(id))?.username).toBe(`boss${i}`);
        expect(await account(f, "B")).toBe("privileged");
        // Rights given after the join stop sign-in too.
        const u = await f.addUser(`nora${i}`);
        await f.links.join("N", [], u.id);
        expect(await account(f, "N")).toBe(`nora${i}`);
        await f.change(u.id, rights);
        expect(await account(f, "N")).toBe("privileged");
        // A merged person with a plain account too is given that one.
        const plain = await f.addUser(`plain${i}`);
        await f.links.join("C", [], plain.id);
        expect(await account(f, "D", ["N", "C"])).toBe(`plain${i}`);
        await f.links.unlink(plain.id, "keep");
        await f.links.unlink(boss.id, "keep");
        expect(await f.rows()).toHaveLength(0);
      }
    });

    it("one merged person with a plain account and one with rights: Connect from the one with rights moves nothing, in either link order", async () => {
      for (const [i, rights] of ([{ role: "admin" }, { canRelease: true }, { canInvite: true }] as const).entries()) {
        for (const bossFirst of [true, false]) {
          const f = await make();
          const [boss, plain] = [await f.addUser(`boss${i}`, rights), await f.addUser(`plain${i}`)];
          if (bossFirst) await f.links.join("Q", [], boss.id);
          await f.links.join("M", [], plain.id);
          if (!bossFirst) await f.links.join("Q", [], boss.id);
          const before = structuredClone(await f.rows());
          // Q and M were merged into R at spacechild.love; the holder presses Connect, signed in to the account with rights.
          for (const [id, merged] of [["R", ["Q", "M"]], ["R", ["M", "Q"]], ["Q", ["M"]], ["M", ["Q"]], ["M", []]] as const) {
            expect([id, (await f.links.resolve(id, [...merged], boss.id)).kind]).toEqual([id, "other"]);
          }
          expect(await f.rows()).toEqual(before);
          // The plain account, which may have no password anyone knows, is still opened by its own id, and the
          // account with rights is still the one the builder finds for its id.
          expect(await account(f, "M")).toBe(`plain${i}`);
          expect((await f.links.accountFor("Q"))?.username).toBe(`boss${i}`);
          expect((await f.links.accountFor("R"))).toBeUndefined();
          // Once the plain account is disconnected, Connect follows the merge for the holder.
          await f.links.unlink(plain.id, "keep");
          const own = await f.links.resolve("R", ["Q", "M"], boss.id);
          expect(own.kind === "account" && [own.user.username, own.displaced]).toEqual([`boss${i}`, []]);
        }
      }
    });

    it("disconnecting removes every id of the account, and it can be joined again", async () => {
      const f = await make();
      const u = await f.addUser("nora");
      await f.links.join("B", ["A"], u.id);
      await f.links.unlink(u.id, "keep");
      expect(await f.rows()).toHaveLength(0);
      expect(await f.links.join("Z", [], u.id)).toEqual({ ok: true });
    });
  });
}
