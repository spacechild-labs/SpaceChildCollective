import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import { z } from "zod";
import type { User } from "@shared/schema";
import { CAMPAIGN_ID_RE, type LedgerEvidence } from "@shared/ledger-schema";
import type { PublicCampaign, PublicRecord } from "@shared/ledger-public";
import { campaignInputSchema, evidenceSchema, recordInputSchema } from "@shared/ledger-validate";
import { DrizzleLedgerStore } from "../services/ledger/drizzle-store";
import { NonceCache } from "../services/ledger/nats-door";
import { KeyBudget } from "../services/ledger/rate-limits";
import { actorFromUser, type LedgerService, type PublicEvent } from "../services/ledger/service";
import { LedgerError, MAX_LIST_LIMIT, type Actor } from "../services/ledger/types";
import { drizzleAccountLock, isAgent, type SpaceChildLinks } from "../services/space-child/links";
import { SC_ID_RE } from "../services/space-child/settings";

/**
 * POST /api/builder-door: the app builder's server (the portal) acts here for one person, named by Space Child id.
 * It can never name a research account, make one, or use admin rights. An agent's account is refused on every call.
 * A person's account with admin, release or invite rights is served, but only ever as a plain member: every call acts
 * as role "user" without release rights, and held, setsStatus, decision, correction, release and every other
 * admin-only field or operation is refused as invalid input (400). Closed while RESEARCH_DOOR_SECRET is unset.
 *
 * The two writing calls also carry expectUsername: the name the person was shown on the review. It is compared with
 * the account the id opens in the same step as the write (see DoorWrite), and the answer is 409 account_changed, with
 * nothing written, when they differ.
 */

export const DOOR_SKEW_MS = 60_000;

/** What is signed: "\n" between the lines, none at the end. */
export function doorSignature(secret: string, time: string, nonce: string, rawBody: Buffer | string): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", secret).update(["scrc-builder-v1", time, nonce, bodyHash].join("\n"), "utf8").digest("hex");
}

export interface PanelRecord {
  id: string; campaignId: string | null; kind: string; title: string; excerpt: string; standing: string;
  authorUsername: string; createdAt: string; correctsId: string | null; reviewsId: string | null; verdict: string | null;
  amendsId: string | null; aboutId: string | null; correctedBy: string[]; brokenBy: string[]; tier: string | null; contentHash: string;
}

export function toPanelRecord(r: PublicRecord): PanelRecord {
  return {
    id: r.id, campaignId: r.campaignId, kind: r.kind, title: r.title, excerpt: r.body.slice(0, 280), standing: r.standing,
    authorUsername: r.authorUsername, createdAt: r.createdAt, correctsId: r.correctsId, reviewsId: r.reviewsId, verdict: r.verdict,
    amendsId: r.amendsId, aboutId: r.aboutId, correctedBy: r.correctedBy, brokenBy: r.brokenBy,
    tier: r.verification?.tier ?? null, contentHash: r.contentHash,
  };
}

const scUserId = z.string().regex(SC_ID_RE);
const campaignId = z.string().regex(CAMPAIGN_ID_RE);
const expectUsername = z.string().min(1).max(200);
const recordSchema = z.object({
  campaignId,
  kind: z.enum(["preregistration", "run", "result", "failure", "note"]),
  title: z.string(),
  body: z.string().default(""),
  standing: z.enum(["measured", "unverified"]).default("unverified"),
  evidence: z.array(evidenceSchema).max(10).default([]),
  clientRef: z.string().regex(/^builder:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
}).strict().refine((r) => r.standing === "unverified" || (r.kind !== "preregistration" && r.kind !== "note"), {
  message: "a plan or a note cannot be marked as measured", path: ["standing"],
});
const requestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("me"), scUserId }).strict(),
  z.object({ op: z.literal("campaigns"), scUserId, q: z.string().max(100).optional() }).strict(),
  z.object({ op: z.literal("campaign"), scUserId, campaignId }).strict(),
  z.object({ op: z.literal("record"), scUserId, recordId: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/) }).strict(),
  z.object({ op: z.literal("campaign.create"), scUserId, expectUsername, campaign: z.unknown() }).strict(),
  z.object({ op: z.literal("file"), scUserId, expectUsername, record: recordSchema }).strict(),
]);
type DoorRequest = z.infer<typeof requestSchema>;

class DoorError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string, readonly extra: Record<string, unknown> = {}) {
    super(message ?? "");
  }
}
const invalid = (e: z.ZodError) => {
  const i = e.issues[0];
  return new DoorError(400, "invalid_input", `${i?.path.join(".") || "request"}: ${i?.message ?? "not valid"}`);
};

const sameLinks = (a: Array<{ label: string; url: string }>, b: Array<{ label: string; url: string }>) =>
  a.length === b.length && a.every((x, i) => x.label === b[i].label && x.url === b[i].url);
const sameEvidence = (a: LedgerEvidence[], b: LedgerEvidence[]) =>
  sameLinks(a, b) && a.every((x, i) => (x.sha256 ?? null) === (b[i].sha256 ?? null) && (x.bytes ?? null) === (b[i].bytes ?? null));

/**
 * Runs one writing call. `fn` gets the account the id opens at that moment and a ledger to write with. Nothing that
 * changes which account the id opens may take effect between that look and the end of the write, and when `fn` throws,
 * nothing it wrote may stay.
 */
export type DoorWrite = <T>(scUserId: string, fn: (user: User | undefined, svc: LedgerService) => Promise<T>) => Promise<T>;

/**
 * The Postgres version: one transaction on one connection. It takes the lock every link change takes, reads the
 * account, and the ledger writes through that same transaction, so the check and the record are committed together.
 * People hear of the new record only after the commit.
 */
export function drizzleDoorWrite(db: any, svc: LedgerService): DoorWrite {
  const locked = drizzleAccountLock(db);
  return async (scUserId, fn) => {
    const announced: PublicEvent[] = [];
    const out = await locked(scUserId, (user, tx) => fn(user, svc.within(new DrizzleLedgerStore(tx), announced)));
    for (const e of announced) svc.announce(e);
    return out;
  };
}

export interface DoorDeps {
  links: Pick<SpaceChildLinks, "accountFor">;
  svc: LedgerService;
  write: DoorWrite;
  log?: (line: string) => void;
  now?: () => number;
  startedAt?: number;
  budget?: KeyBudget;
  nonces?: NonceCache;
}

export function createBuilderDoor(deps: DoorDeps): RequestHandler {
  const now = deps.now ?? (() => Date.now());
  const startedAt = deps.startedAt ?? now();
  const budget = deps.budget ?? new KeyBudget(now);
  // A signature is good for 60 s either side of its time, so a nonce must be remembered for more than 120 s.
  const nonces = deps.nonces ?? new NonceCache(2 * DOOR_SKEW_MS + 10_000);

  // Bad calls are not counted per address. Every caller arrives through the portal's one address (or the proxy's), so
  // a count would let anyone who can send junk shut the portal out. A call is let in by its signature and nothing else.
  function checkSignature(req: Request, secret: string): void {
    const refuse = (): never => { throw new DoorError(401, "bad_signature"); };
    const time = req.get("x-scrc-time") ?? "";
    const nonce = req.get("x-scrc-nonce") ?? "";
    const sig = req.get("x-scrc-sig") ?? "";
    const raw = (req as { rawBody?: unknown }).rawBody;
    if (!/^\d{1,12}$/.test(time) || !/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig) || !Buffer.isBuffer(raw)) return refuse();
    const at = Number(time) * 1000;
    if (Math.abs(now() - at) > DOOR_SKEW_MS) return refuse();
    if (!timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(doorSignature(secret, time, nonce, raw), "hex"))) return refuse();
    // Used nonces are forgotten on a restart, so nothing signed before it is accepted. The portal's clock may run a
    // little behind this one: it is told to wait, and how long, and nothing is done.
    if (at < startedAt) throw new DoorError(503, "just_started", undefined, { retryAfter: Math.min(60, Math.max(1, Math.ceil((startedAt - at) / 1000))) });
    const added = nonces.tryAdd(nonce, now());
    if (added === "replayed") return refuse();
    if (added === "full") throw new DoorError(503, "busy");
  }

  function spend(bucket: "file" | "read", key: string): void {
    if (!budget.take(bucket, key)) throw new DoorError(429, "rate_limited", undefined, { retryAfter: budget.retryAfter(bucket, key) });
  }

  async function run(p: DoorRequest, user: User, actor: Actor, svc: LedgerService): Promise<unknown> {
    switch (p.op) {
      case "me":
        return { account: { username: user.username, displayName: user.displayName || null } };
      case "campaigns": {
        const q = (p.q ?? "").trim().toLowerCase();
        const mine = (c: PublicCampaign) => (c.ownerUsername === user.username ? 1 : 0);
        const found = (await svc.listCampaigns()).filter((c) => c.id.toLowerCase().includes(q) || c.title.toLowerCase().includes(q));
        found.sort((a, b) => mine(b) - mine(a) || b.createdAt.localeCompare(a.createdAt));
        return { campaigns: found.slice(0, 50) };
      }
      case "campaign": {
        // Read as an anonymous visitor everywhere in this file: records held for approval never reach the builder.
        const view = await svc.getCampaignView(null, p.campaignId);
        if (!view) throw new DoorError(404, "not_found");
        const last = view.records[view.records.length - 1];
        const truncated = view.records.length >= MAX_LIST_LIMIT
          && (await svc.listRecords(null, { campaignId: p.campaignId, before: last.createdAt, limit: 1 })).length > 0;
        return { campaign: view.campaign, mine: view.campaign.ownerUsername === user.username, records: view.records.map(toPanelRecord), truncated };
      }
      case "record": {
        const view = await svc.getRecordView(null, p.recordId);
        if (!view) throw new DoorError(404, "not_found");
        return view;
      }
      case "campaign.create": {
        const parsed = campaignInputSchema.safeParse(p.campaign);
        if (!parsed.success) throw invalid(parsed.error);
        const c = parsed.data;
        try {
          return { campaign: await svc.createCampaign(actor, c), created: true };
        } catch (e) {
          if (!(e instanceof LedgerError) || e.status !== 409) throw e;
        }
        const old = (await svc.getCampaignView(null, c.id, { tiers: false }))?.campaign;
        if (old && old.ownerUsername === user.username && old.title === c.title && old.summary === c.summary && sameLinks(old.links, c.links)) {
          return { campaign: old, created: false };
        }
        throw new DoorError(409, "campaign_id_taken", "That web address is already used by another research project.");
      }
      case "file": {
        const parsed = recordInputSchema.safeParse(p.record);
        if (!parsed.success) throw invalid(parsed.error);
        const r = parsed.data;
        // A reference first used on the site is never taken up here: the ledger would answer with that record and
        // apply its status decision again, and a record filed on the site can carry one.
        const earlier = r.clientRef ? await svc.filedViaOf(actor.id, r.clientRef) : undefined;
        if (earlier && earlier !== "builder") throw new DoorError(409, "client_ref_reused", "This was already filed, with different text.");
        const { record, created } = await svc.file(actor, r, "builder");
        // The ledger answers a repeated clientRef with the first record, even when the text is different.
        const same = created || (record.campaignId === r.campaignId && record.kind === r.kind && record.title === r.title
          && record.body === r.body && record.standing === r.standing && sameEvidence(record.evidence, r.evidence));
        const hidden = record.held && !record.released;
        if (!same || hidden) {
          throw new DoorError(409, "client_ref_reused", "This was already filed, with different text.", hidden ? {} : { record: toPanelRecord(record) });
        }
        return { record: toPanelRecord(record), created };
      }
    }
  }

  function fail(res: Response, error: unknown): void {
    let e: DoorError;
    if (error instanceof DoorError) e = error;
    else if (error instanceof LedgerError) {
      e = error.code === "unknown_campaign" || error.status === 404 ? new DoorError(404, "not_found")
        : error.status === 403 ? new DoorError(403, "forbidden", error.message)
        : new DoorError(400, "invalid_input", error.message);
    } else {
      console.error(`[builder-door] failed: ${(error as Error)?.name ?? "error"} ${(error as { code?: string })?.code ?? ""}`);
      e = new DoorError(500, "internal");
    }
    res.status(e.status).json({ error: e.code, ...(e.message ? { message: e.message } : {}), ...e.extra });
  }

  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    let op = "-";
    let who = "-";
    try {
      const secret = process.env.RESEARCH_DOOR_SECRET;
      if (!secret || secret.length < 32) throw new DoorError(503, "door_closed");
      checkSignature(req, secret);
      const parsed = requestSchema.safeParse(req.body);
      if (!parsed.success) throw invalid(parsed.error);
      const p = parsed.data;
      op = p.op;
      const user = await deps.links.accountFor(p.scUserId);
      if (user) who = user.username;
      spend(op === "file" || op === "campaign.create" ? "file" : "read", user?.id ?? `sc:${p.scUserId}`);
      const usable = (u: User | undefined): User => {
        if (!u) throw new DoorError(404, "no_account");
        if (isAgent(u)) throw new DoorError(403, "account_not_human");
        return u;
      };
      const first = usable(user);
      // Whatever rights the account has on the site, it acts here as a plain member and nothing more.
      const member = (u: User) => actorFromUser({ id: u.id, username: u.username, userType: "human", role: "user", canRelease: false });
      if (p.op === "file" || p.op === "campaign.create") {
        // Looked up again, now in the same step as the write: the person may have been joined to another account
        // since they read the review, or since the look above.
        res.json(await deps.write(p.scUserId, async (found, ledger) => {
          const current = usable(found);
          if (current.username !== p.expectUsername) throw new DoorError(409, "account_changed");
          return run(p, current, member(current), ledger);
        }));
      } else {
        res.json(await run(p, first, member(first), deps.svc));
      }
    } catch (error) {
      fail(res, error);
    }
    deps.log?.(`[builder-door] ${op} user=${who} ${res.statusCode}`);
  };
}
