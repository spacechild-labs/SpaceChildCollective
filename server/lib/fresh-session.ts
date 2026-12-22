import type { Request } from "express";
import type { SessionData } from "express-session";

/**
 * Replaces the browser's session with a new one that holds only `data`, and saves it. Used whenever who is signed in
 * changes, so nothing the last person at this browser left behind (or planted) carries over.
 */
export async function freshSession(req: Request, data: Partial<SessionData>): Promise<void> {
  await new Promise<void>((resolve, reject) => req.session.regenerate((e) => (e ? reject(e) : resolve())));
  Object.assign(req.session, data);
  await saveSession(req);
}

/** Saves now. Needed before a redirect: the next request can arrive before the automatic save is done. */
export function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.save((e) => (e ? reject(e) : resolve())));
}
