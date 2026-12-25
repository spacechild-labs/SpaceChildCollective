import type { Request, Response, NextFunction } from "express";

/**
 * An address under /api/ that no route answered is a mistake by the caller,
 * so it gets a JSON 404. Without this the page catch-all answered it with the
 * site's HTML and status 200, which a program reads as a success and then
 * fails to parse.
 */
export function apiNotFound(req: Request, res: Response, next: NextFunction) {
  const path = (req.originalUrl || "").split("?")[0].toLowerCase();
  if (path !== "/api" && !path.startsWith("/api/")) return next();
  res.status(404).json({ error: "Not found" });
}
