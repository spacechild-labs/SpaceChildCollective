import type { RequestHandler } from "express";
import { storage } from "../storage";
import { sanitizeUser } from "../lib/sanitize";
import { freshSession } from "../lib/fresh-session";
import { proofMatches } from "../lib/password-proof";

/** Sign-in with a username and password (sent as its SHA-256, zkProof). */
export const loginHandler: RequestHandler = async (req, res) => {
  try {
    const { username, zkProof } = req.body ?? {};
    if (!username || !zkProof || typeof username !== "string" || typeof zkProof !== "string") {
      res.status(400).json({ error: "Username and proof required" });
      return;
    }
    const user = await storage.getUserByUsername(username);
    if (!(await proofMatches(user, zkProof)) || !user) {
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }
    await freshSession(req, { userId: user.id });
    res.json({ user: sanitizeUser(user) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
