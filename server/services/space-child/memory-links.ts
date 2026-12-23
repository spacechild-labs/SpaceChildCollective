import { randomUUID } from "node:crypto";
import type { SpaceChildLink, User } from "@shared/schema";
import { SpaceChildLinks, type LinkTx } from "./links";

/** For tests: the same rules over plain maps. One transaction at a time; a thrown error undoes it. */
export class MemoryLinkDb {
  users = new Map<string, User>();
  links = new Map<string, SpaceChildLink>();
  endedSessions: Array<{ userId: string; keepSid: string }> = [];
  readonly store = new SpaceChildLinks((fn) => this.run(fn));
  private queue: Promise<unknown> = Promise.resolve();
  private clock = 0;

  addUser(u: Partial<User> & { username: string }): User {
    const user = {
      id: randomUUID(), zkpCommitment: "x", userType: "human", role: "user", canRelease: false, canInvite: false,
      displayName: u.username, createdAt: new Date(), ...u,
    } as User;
    this.users.set(user.id, user);
    return user;
  }

  /** As drizzleAccountLock: `fn` runs with the account the id opens, and no link changes until it is done. */
  locked<T>(scUserId: string, fn: (user: User | undefined) => Promise<T>): Promise<T> {
    return this.run(async (tx) => {
      const row = await tx.row(scUserId);
      return fn(row && await tx.user(row.userId));
    });
  }

  private run<T>(fn: (tx: LinkTx) => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      const before = { users: new Map(this.users), links: new Map([...this.links].map(([k, v]) => [k, { ...v }])) };
      try { return await fn(this.tx()); } catch (e) { this.users = before.users; this.links = before.links; throw e; }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private tx(): LinkTx {
    const L = this.links;
    const add = (scUserId: string, userId: string, mergedInto: string | null) =>
      L.set(scUserId, { scUserId, userId, mergedInto, previousUserId: null, linkedAt: new Date(++this.clock), lastSeenAt: null });
    const currentOf = (userId: string) => [...L.values()].find((r) => r.userId === userId && !r.mergedInto);
    const conflict = () => Object.assign(new Error("duplicate key"), { code: "23505", constraint: "space_child_links_one_person" });
    return {
      row: async (id) => L.get(id),
      currentRows: async (ids) => ids.map((i) => L.get(i)).filter((r): r is SpaceChildLink => Boolean(r && !r.mergedInto))
        .sort((a, b) => a.linkedAt.getTime() - b.linkedAt.getTime()),
      currentOf: async (userId) => currentOf(userId),
      user: async (id) => this.users.get(id),
      usernameTaken: async (n) => [...this.users.values()].some((u) => u.username.toLowerCase() === n.toLowerCase()),
      insertUser: async (u) => this.addUser(u as any),
      repoint: async (ids, userId, into) => {
        const other = new Set<string>();
        for (const r of ids.map((i) => L.get(i))) {
          if (!r) continue;
          if (r.userId !== userId) { other.add(r.userId); r.previousUserId = r.userId; }
          r.userId = userId; r.mergedInto = into;
        }
        return [...other];
      },
      insertCurrent: async (id, userId) => { if (L.has(id) || currentOf(userId)) throw conflict(); add(id, userId, null); },
      insertAliases: async (ids, userId, into) => { for (const i of ids) if (!L.has(i)) add(i, userId, into); },
      touch: async (id) => { const r = L.get(id); if (r) r.lastSeenAt = new Date(++this.clock); },
      deleteForUser: async (userId) => { for (const [k, r] of L) if (r.userId === userId) L.delete(k); },
      endSessions: async (userId, keepSid) => { this.endedSessions.push({ userId, keepSid }); },
    };
  }
}
