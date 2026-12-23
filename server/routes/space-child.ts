import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type Request, type RequestHandler, type Response } from "express";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import { z } from "zod";
import type { InsertUser, User } from "@shared/schema";
import { freshSession, saveSession } from "../lib/fresh-session";
import { proofMatches } from "../lib/password-proof";
import { sanitizeUser } from "../lib/sanitize";
import { siteUrl } from "../lib/site-url";
import { usernameSchema } from "../services/ledger/invites";
import { SignInError, type SpaceChildClient, type SpaceChildPerson } from "../services/space-child/client";
import { barred, type SpaceChildLinks } from "../services/space-child/links";
import { PendingSignIns, type PendingSignIn, type SignInIntent } from "../services/space-child/pending";
import { passwordSignupOpen, SC_APP_NAME, spaceChildAuthUrl, spaceChildSigninOn } from "../services/space-child/settings";

declare module "express-session" {
  interface SessionData {
    /** The sign-in this browser started: used once, by /sso/callback. */
    sc?: { state: string; intent: SignInIntent; returnTo: string; userId: string | null; exp: number };
    /** Key into the in-memory PendingSignIns. The address itself is never put in the session. */
    scPendingId?: string;
    /** Name of the person's other account after a merge at spacechild.love; told once, in Settings. */
    scOtherAccount?: string;
  }
}

export interface SpaceChildDeps {
  links: SpaceChildLinks;
  users: { getUser(id: string): Promise<User | undefined>; getUserByUsername(name: string): Promise<User | undefined> };
  client: SpaceChildClient;
  pending?: PendingSignIns;
  now?: () => number;
}

const START_TTL_MS = 10 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const proof = z.string().min(1).max(200);
const createSchema = z.object({ username: usernameSchema, displayName: z.string().trim().min(2).max(120).optional() }).strict();
const joinSchema = z.object({ username: z.string().min(1).max(200), zkProof: proof }).strict();
const unlinkSchema = z.object({ zkProof: proof }).strict();

/** A path on this site, or "/". */
export function safeReturn(raw: unknown): string {
  return typeof raw === "string" && raw.length <= 200 && /^\/(?!\/)[^\\\x00-\x1f]*$/.test(raw) ? raw : "/";
}

/** A person's account, whatever its rights: the kind that can be joined. An agent's never is. */
const isHuman = (u: User | undefined): u is User => u?.userType === "human";

export function createSpaceChildRouter({ links, users, client, pending = new PendingSignIns(), now = () => Date.now() }: SpaceChildDeps): Router {
  const r = Router();
  const back = (res: Response, why: string) => res.redirect(302, `/auth?sso=${why}`);
  const busy: RequestHandler = (_req, res) => back(res, "busy");
  const perIp = () => rateLimit({ windowMs: WINDOW_MS, limit: 30, standardHeaders: true, legacyHeaders: false, handler: busy });
  const sessionUser = async (req: Request) => (req.session.userId ? users.getUser(req.session.userId) : undefined);

  const noStore: RequestHandler = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
  // Sites under *.spacechild.love share our cookies' "same site", so a plain form there could post here. JSON cannot be
  // sent from another origin without our leave.
  const jsonOnly: RequestHandler = (req, res, next) => {
    if (req.is("application/json")) return next();
    res.status(415).json({ error: "invalid_input", message: "Send JSON." });
  };
  const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res) => {
    fn(req, res).catch((e) => {
      console.error(`[space-child] ${req.method} ${req.path} failed: ${e?.name ?? "error"} ${e?.code ?? ""}`);
      if (!res.headersSent) res.status(500).json({ error: "internal", message: "Something went wrong. Try again." });
    });
  };

  r.use(["/api/auth/space-child", "/api/auth/options", "/sso/callback"], noStore);

  r.get("/api/auth/options", (_req, res) => { res.json({ spaceChild: spaceChildSigninOn(), passwordSignup: passwordSignupOpen() }); });

  r.get("/api/auth/space-child/start", perIp(), handle(async (req, res) => {
    if (!spaceChildSigninOn()) return back(res, "off");
    const intent: SignInIntent = req.query.intent === "join" ? "join" : "signin";
    const me = await sessionUser(req);
    if (intent === "join" && !isHuman(me)) return res.redirect(302, "/auth");
    const state = randomBytes(32).toString("hex");
    req.session.sc = {
      state, intent, returnTo: safeReturn(req.query.return), userId: intent === "join" ? me!.id : null, exp: now() + START_TTL_MS,
    };
    await saveSession(req);
    // "login" always asks who is signing in; "authorize" reuses whoever is signed in at spacechild.love.
    const step = req.query.switch === "1" ? "login" : "authorize";
    const callback = encodeURIComponent(`${siteUrl()}/sso/callback?state=${state}`);
    res.redirect(302, `${spaceChildAuthUrl()}/api/space-child-auth/sso/${step}?subdomain=${SC_APP_NAME}&callback=${callback}`);
  }));

  r.get("/sso/callback", perIp(), async (req, res) => {
    res.set("Referrer-Policy", "no-referrer");
    try {
      await finish(req, res);
    } catch (e: any) {
      if (e instanceof SignInError) return back(res, e.problem);
      console.error(`[space-child] sign-in failed: ${e?.name ?? "error"} ${e?.code ?? ""}`);
      back(res, "failed");
    }
  });

  async function finish(req: Request, res: Response): Promise<void> {
    const sc = req.session.sc;
    if (sc) { delete req.session.sc; await saveSession(req); }
    if (!spaceChildSigninOn()) return back(res, "off");
    const given = Buffer.from(typeof req.query.state === "string" ? req.query.state : "");
    const expected = Buffer.from(sc?.state ?? "");
    const mine = Boolean(sc) && given.length === expected.length && timingSafeEqual(given, expected);
    if (!sc || !mine || sc.exp <= now() || (sc.intent === "join" && req.session.userId !== sc.userId)) return back(res, "expired");
    const code = req.query.code;
    if (typeof code !== "string" || !code || code.length > 2000) return back(res, "declined");

    const person = await client.person(code);
    // Connect in Settings: the account signed in at this browser (checked above) is found whatever its rights.
    const joining = sc.intent === "join";
    const found = await links.resolve(person.id, person.mergedIds, joining ? sc.userId ?? undefined : undefined);
    if (found.kind === "agent") return back(res, "agent");
    if (found.kind === "other") return res.redirect(302, "/settings?sso=other_account");
    if (found.kind === "privileged") return joining ? res.redirect(302, "/settings?sso=other_account") : back(res, "privileged");

    if (found.kind === "account") {
      const other = found.displaced[0]?.username;
      for (const d of found.displaced) console.log(`[space-child] merged: account ${d.id} is now opened as ${found.user.id}`);
      if (sc.intent === "join") {
        if (found.user.id !== sc.userId) return res.redirect(302, "/settings?sso=other_account");
        if (other) { req.session.scOtherAccount = other; await saveSession(req); }
        return res.redirect(302, "/settings?sso=joined");
      }
      // Said again at the one place a session is opened without a password: never an agent's account, never one with
      // admin, release or invite rights. The account is read again, so rights given a moment ago count.
      const why = barred(await users.getUser(found.user.id));
      if (why) return back(res, why);
      await freshSession(req, { userId: found.user.id, ...(other ? { scOtherAccount: other } : {}) });
      return res.redirect(302, other ? "/settings" : sc.returnTo);
    }

    const me = await sessionUser(req);
    const canJoin = isHuman(me) && !(await links.currentLink(me.id));
    if (!canJoin && sc.intent === "join") {
      return isHuman(me) ? res.redirect(302, "/settings?sso=account_linked") : back(res, "agent");
    }
    await wait(req, person, canJoin ? me!.id : null, sc.returnTo);
    res.redirect(302, "/welcome");
  }

  /** Remembers the person until they choose. A new session, so nobody else holding the old one can choose for them. */
  async function wait(req: Request, person: SpaceChildPerson, boundUserId: string | null, returnTo: string): Promise<void> {
    const scPendingId = pending.add({
      scUserId: person.id, mergedIds: person.mergedIds, displayName: person.displayName, email: person.email,
      intent: boundUserId ? "join" : "signin", boundUserId, returnTo,
    });
    await freshSession(req, { scPendingId, ...(boundUserId ? { userId: boundUserId } : {}) });
  }

  /** The pending sign-in, only if it still belongs to whoever is at this browser. Otherwise it is thrown away. */
  function usable(req: Request): PendingSignIn | undefined {
    const p = pending.get(req.session.scPendingId);
    if (!p) return undefined;
    const ok = spaceChildSigninOn() && (p.intent === "join" ? req.session.userId === p.boundUserId : !req.session.userId);
    if (ok) return p;
    pending.delete(req.session.scPendingId);
    return undefined;
  }
  const gone = (res: Response) => res.status(410).json({ error: "pending_expired", message: "This page has expired. Sign in again." });
  const linkProblem = (res: Response, reason: string) => {
    const [status, message] = ({
      already_linked: [409, "That Space Child account already opens an account here. Sign in with Space Child."],
      account_linked: [409, "This account is already joined to another Space Child account."],
      agent_account: [403, "That account belongs to an agent. People cannot sign in to it this way."],
      privileged_account: [403, "That Space Child account is joined to an account with admin, release or invite rights here. Sign in to it with its username and password."],
      username_taken: [409, "That username is taken. Pick another."],
    } as Record<string, [number, string]>)[reason];
    res.status(status).json({ error: reason, message });
  };
  const wrongDetails = (res: Response, message = "That username and password do not match.") =>
    res.status(401).json({ error: "wrong_details", message });

  r.get("/api/auth/space-child/pending", handle(async (req, res) => {
    const p = usable(req);
    if (!p) return res.status(404).json({ error: "no_pending" });
    const bound = p.boundUserId ? await users.getUser(p.boundUserId) : undefined;
    res.json({ displayName: p.displayName, email: p.email, intent: p.intent, username: bound?.username ?? null, returnTo: p.returnTo });
  }));

  r.post("/api/auth/space-child/cancel", jsonOnly, handle(async (req, res) => {
    pending.delete(req.session.scPendingId);
    delete req.session.scPendingId;
    res.json({ ok: true });
  }));

  r.post("/api/auth/space-child/create", jsonOnly, handle(async (req, res) => {
    const p = usable(req);
    if (!p || p.intent !== "signin") return gone(res);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid_input", message: parsed.error.issues[0]?.message });
    const { username, displayName } = parsed.data;
    // Always a plain member, even on a site that has no admin yet. The password is random and known to nobody.
    // The display name is public, so the Space Child name (often a real name) is never used for it unasked.
    const made = await links.create(p.scUserId, p.mergedIds, {
      username, displayName: displayName ?? username, userType: "human", role: "user",
      canRelease: false, canInvite: false, zkpCommitment: await bcrypt.hash(randomBytes(32).toString("hex"), 12),
      bio: null, researchInterests: [],
    } as InsertUser);
    if (!made.ok) return linkProblem(res, made.reason);
    pending.delete(req.session.scPendingId);
    await freshSession(req, { userId: made.user.id });
    res.status(201).json({ user: sanitizeUser(made.user), returnTo: p.returnTo });
  }));

  r.post("/api/auth/space-child/join", jsonOnly, handle(async (req, res) => {
    const p = usable(req);
    if (!p) return gone(res);
    const parsed = joinSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid_input", message: "Enter your username and password." });
    const user = await users.getUserByUsername(parsed.data.username);
    const ok = await proofMatches(user, parsed.data.zkProof);
    if (!ok || !user || (p.boundUserId && user.id !== p.boundUserId)) return wrongDetails(res);
    if (!isHuman(user)) return linkProblem(res, "agent_account");
    const joined = await links.join(p.scUserId, p.mergedIds, user.id);
    if (!joined.ok) return linkProblem(res, joined.reason);
    pending.delete(req.session.scPendingId);
    await freshSession(req, { userId: user.id });
    res.json({ user: sanitizeUser(user), returnTo: p.returnTo });
  }));

  r.get("/api/auth/space-child/status", handle(async (req, res) => {
    const me = await sessionUser(req);
    if (!me) return res.status(401).json({ error: "Authentication required" });
    const link = await links.currentLink(me.id);
    const otherAccount = req.session.scOtherAccount ?? null;
    if (otherAccount) { delete req.session.scOtherAccount; await saveSession(req); }
    // siteSignIn false: the account has admin, release or invite rights, so Space Child sign-in does not open it here.
    res.json({ connected: Boolean(link), linkedAt: link?.linkedAt.toISOString() ?? null, otherAccount, siteSignIn: !barred(me) });
  }));

  r.post("/api/auth/space-child/unlink", jsonOnly, handle(async (req, res) => {
    const me = await sessionUser(req);
    if (!me) return res.status(401).json({ error: "Authentication required" });
    if (!isHuman(me)) return linkProblem(res, "agent_account");
    const parsed = unlinkSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid_input", message: "Enter your password." });
    if (!(await proofMatches(me, parsed.data.zkProof))) return wrongDetails(res, "That password is not right.");
    await links.unlink(me.id, req.sessionID);
    res.json({ ok: true });
  }));

  return r;
}
