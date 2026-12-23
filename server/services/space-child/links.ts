import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { spaceChildLinks, users, type InsertUser, type SpaceChildLink, type User } from "@shared/schema";

export type Resolved =
  | { kind: "none" }
  | { kind: "agent" }
  /** The account has admin, release or invite rights: Space Child sign-in does not open it, its password does. */
  | { kind: "privileged" }
  /** Connect from an account with such rights, and the person's ids already open a different account. Nothing is changed. */
  | { kind: "other" }
  /** `displaced`: other accounts whose Space Child id was merged into this person just now. They keep their records. */
  | { kind: "account"; user: User; displaced: User[] };

export type CreateResult = { ok: true; user: User } | { ok: false; reason: "already_linked" | "agent_account" | "privileged_account" | "username_taken" };
export type JoinResult = { ok: true } | { ok: false; reason: "already_linked" | "agent_account" | "privileged_account" | "account_linked" };

/** An agent's account is never joined to a Space Child person, opened by Space Child sign-in, or used from the builder. */
export const isAgent = (u: User | undefined): boolean => !u || u.userType !== "human";

/**
 * Why Space Child sign-in does not open a session in an account; null when it may. A person's account with admin,
 * release or invite rights can be joined (with its password) and is served at the builder's door as a plain member,
 * but a Space Child account alone never opens it on this site. Checked at every sign-in, not only at the join: rights
 * and kind can change later.
 */
export function barred(u: User | undefined): "agent" | "privileged" | null {
  if (isAgent(u)) return "agent";
  return u!.role === "admin" || u!.canRelease || u!.canInvite ? "privileged" : null;
}
const reasonFor = { agent: "agent_account", privileged: "privileged_account", account: "already_linked", other: "already_linked" } as const;

/** The few reads and writes the rules below need, all inside one locked transaction. */
export interface LinkTx {
  row(scUserId: string): Promise<SpaceChildLink | undefined>;
  /** Current rows (merged_into null) among these ids, oldest link first. */
  currentRows(scUserIds: string[]): Promise<SpaceChildLink[]>;
  currentOf(userId: string): Promise<SpaceChildLink | undefined>;
  user(id: string): Promise<User | undefined>;
  usernameTaken(username: string): Promise<boolean>;
  insertUser(u: InsertUser): Promise<User>;
  /** Makes these ids older ids of `into`, on account `userId`. Returns the other accounts they pointed at. */
  repoint(scUserIds: string[], userId: string, into: string): Promise<string[]>;
  insertCurrent(scUserId: string, userId: string): Promise<void>;
  /** Existing rows are left alone. */
  insertAliases(scUserIds: string[], userId: string, into: string): Promise<void>;
  touch(scUserId: string): Promise<void>;
  deleteForUser(userId: string): Promise<void>;
  /** Signs the account out everywhere but in session `keepSid`. */
  endSessions(userId: string, keepSid: string): Promise<void>;
}
export type RunLinkTx = <T>(fn: (tx: LinkTx) => Promise<T>) => Promise<T>;

/** Which Space Child person opens which research account. Links are made only by create() and join(). */
export class SpaceChildLinks {
  /** `run` changes links, one at a time. `read` only looks, and does not wait for them. */
  constructor(private readonly run: RunLinkTx, private readonly read: RunLinkTx = run) {}

  /** The account an id is joined to, current or older id alike. Callers must check isAgent(), and barred() before a session: kind and rights can change later. */
  accountFor(scUserId: string): Promise<User | undefined> {
    return this.read(async (tx) => {
      const row = await tx.row(scUserId);
      return row && tx.user(row.userId);
    });
  }

  currentLink(userId: string): Promise<SpaceChildLink | undefined> {
    return this.read((tx) => tx.currentOf(userId));
  }

  /**
   * Finds the person's account at sign-in, and follows accounts merged at spacechild.love.
   * `own` is the account already signed in at this browser, when its holder is connecting it (never at a plain
   * sign-in): that one account is found even when it has admin, release or invite rights. Any other such account is
   * answered as "privileged" and nothing is changed. For such an `own` account no id is ever moved from, or to, a
   * different account: when any of the person's ids opens another account the answer is "other" and nothing is changed.
   */
  resolve(scUserId: string, mergedIds: string[], own?: string): Promise<Resolved> {
    return this.run((tx) => this.resolveIn(tx, scUserId, mergedIds, own));
  }

  private async resolveIn(tx: LinkTx, id: string, mergedIds: string[], own?: string): Promise<Resolved> {
    const bar = (u: User | undefined) => {
      const why = barred(u);
      return why === "privileged" && u!.id === own ? null : why;
    };
    const merged = mergedIds.filter((m) => m !== id);
    if (own && barred(await tx.user(own)) === "privileged") {
      // Following a merge here would take a plain account's ids (it may have no password anyone knows, so no other
      // way in), or hand this account's id to the plain one. The holder disconnects one of the two first.
      for (const i of [id, ...merged]) {
        const r = await tx.row(i);
        if (!r || r.userId === own) continue;
        return { kind: isAgent(await tx.user(r.userId)) ? "agent" : "other" };
      }
    }
    const row = await tx.row(id);
    let user: User | undefined;
    if (row) {
      user = await tx.user(row.userId);
      const why = bar(user);
      if (!user || why) return { kind: why ?? "agent" };
      if (row.mergedInto) return { kind: "account", user, displaced: [] };
    } else {
      let why: "agent" | "privileged" | undefined;
      for (const r of await tx.currentRows(merged)) {
        const u = await tx.user(r.userId);
        const no = bar(u);
        if (u && !no) { user = u; break; }
        why ??= no ?? "agent";
      }
      if (!user) return { kind: why ?? "none" };
    }
    const displaced = await this.attach(tx, id, merged, user.id);
    const others = (await Promise.all(displaced.map((d) => tx.user(d)))).filter((u): u is User => Boolean(u));
    return { kind: "account", user, displaced: others };
  }

  /** Older ids move first: the index allows one current id an account. */
  private async attach(tx: LinkTx, id: string, merged: string[], userId: string): Promise<string[]> {
    const displaced = await tx.repoint(merged, userId, id);
    if (!(await tx.row(id))) await tx.insertCurrent(id, userId);
    await tx.insertAliases(merged, userId, id);
    await tx.touch(id);
    return displaced;
  }

  /** A new account for this person. The account and its link are made together or not at all. */
  async create(id: string, mergedIds: string[], user: InsertUser): Promise<CreateResult> {
    try {
      return await this.run(async (tx): Promise<CreateResult> => {
        const found = await this.resolveIn(tx, id, mergedIds);
        if (found.kind !== "none") return { ok: false, reason: reasonFor[found.kind] };
        if (await tx.usernameTaken(user.username)) return { ok: false, reason: "username_taken" };
        const made = await tx.insertUser(user);
        await this.attach(tx, id, mergedIds.filter((m) => m !== id), made.id);
        return { ok: true, user: made };
      });
    } catch (e: any) {
      const pg = e?.cause ?? e;
      if (pg?.code !== "23505") throw e;
      return { ok: false, reason: String(pg.constraint ?? "").includes("username") ? "username_taken" : "already_linked" };
    }
  }

  /**
   * Joins an existing account to this person. The caller has checked that account's password. A person's account with
   * admin, release or invite rights may be joined; an agent's never.
   */
  join(id: string, mergedIds: string[], userId: string): Promise<JoinResult> {
    return this.run(async (tx): Promise<JoinResult> => {
      if (isAgent(await tx.user(userId))) return { ok: false, reason: "agent_account" };
      const found = await this.resolveIn(tx, id, mergedIds);
      if (found.kind !== "none") return { ok: false, reason: reasonFor[found.kind] };
      if (await tx.currentOf(userId)) return { ok: false, reason: "account_linked" };
      await this.attach(tx, id, mergedIds.filter((m) => m !== id), userId);
      return { ok: true };
    });
  }

  /** Removes the join and signs out everyone else in that account. */
  unlink(userId: string, keepSid: string): Promise<void> {
    return this.run(async (tx) => {
      await tx.deleteForUser(userId);
      await tx.endSessions(userId, keepSid);
    });
  }
}

const LOCK_KEY = 727001;

/** The Postgres version. One lock for every change, so two sign-ins of one person cannot cross. */
export function drizzleLinks(db: any): SpaceChildLinks {
  return new SpaceChildLinks(
    (fn) => db.transaction(async (t: any) => {
      await t.execute(sql`SELECT pg_advisory_xact_lock(${sql.raw(String(LOCK_KEY))})`);
      return fn(queries(t));
    }),
    (fn) => fn(queries(db)),
  );
}

/**
 * Runs `fn` with the account an id opens right now, inside the lock that every change of a link takes, and hands it the
 * transaction. Until `fn` is done and that transaction has ended, no sign-in, join or disconnect can change which
 * account the id opens, and the account's row (its name, kind and rights) cannot be changed or removed.
 */
export function drizzleAccountLock(db: any) {
  return <T>(scUserId: string, fn: (user: User | undefined, tx: any) => Promise<T>): Promise<T> =>
    db.transaction(async (t: any) => {
      await t.execute(sql`SELECT pg_advisory_xact_lock(${sql.raw(String(LOCK_KEY))})`);
      const [row] = await t.select().from(spaceChildLinks).where(eq(spaceChildLinks.scUserId, scUserId));
      const [user] = row ? await t.select().from(users).where(eq(users.id, row.userId)).for("share") : [];
      return fn(user as User | undefined, t);
    });
}

function queries(t: any): LinkTx {
  const L = spaceChildLinks;
  const one = async (q: Promise<any[]>) => (await q)[0];
  return {
    row: (id) => one(t.select().from(L).where(eq(L.scUserId, id))),
    currentRows: async (ids) => (ids.length
      ? t.select().from(L).where(and(inArray(L.scUserId, ids), isNull(L.mergedInto))).orderBy(asc(L.linkedAt), asc(L.scUserId))
      : []),
    currentOf: (userId) => one(t.select().from(L).where(and(eq(L.userId, userId), isNull(L.mergedInto)))),
    user: (id) => one(t.select().from(users).where(eq(users.id, id))),
    usernameTaken: async (name) => (await t.select({ id: users.id }).from(users).where(sql`lower(${users.username}) = lower(${name})`).limit(1)).length > 0,
    insertUser: (u) => one(t.insert(users).values(u).returning()),
    repoint: async (ids, userId, into) => {
      if (!ids.length) return [];
      const before: SpaceChildLink[] = await t.select().from(L).where(inArray(L.scUserId, ids));
      await t.update(L).set({
        previousUserId: sql`case when ${L.userId} <> ${userId} then ${L.userId} else ${L.previousUserId} end`,
        userId, mergedInto: into,
      }).where(inArray(L.scUserId, ids));
      return [...new Set(before.map((r) => r.userId).filter((u) => u !== userId))];
    },
    insertCurrent: async (scUserId, userId) => { await t.insert(L).values({ scUserId, userId }); },
    insertAliases: async (ids, userId, into) => {
      if (ids.length) await t.insert(L).values(ids.map((scUserId) => ({ scUserId, userId, mergedInto: into }))).onConflictDoNothing();
    },
    touch: async (id) => { await t.update(L).set({ lastSeenAt: sql`now()` }).where(eq(L.scUserId, id)); },
    deleteForUser: async (userId) => { await t.delete(L).where(eq(L.userId, userId)); },
    endSessions: async (userId, keepSid) => {
      await t.execute(sql`DELETE FROM user_sessions WHERE sess->>'userId' = ${userId} AND sid <> ${keepSid}`);
    },
  };
}
