import { describe, it, expect, vi } from "vitest";
import type { Request, Response } from "express";
import { apiNotFound } from "./api-not-found";

function run(originalUrl: string) {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const next = vi.fn();
  apiNotFound({ originalUrl } as Request, { status } as unknown as Response, next);
  return { status, json, next };
}

describe("apiNotFound", () => {
  it("answers an unknown /api address with a JSON 404", () => {
    for (const url of ["/api/nope", "/api", "/api/apps/does-not-exist?x=1", "/api/"]) {
      const r = run(url);
      expect(r.status).toHaveBeenCalledWith(404);
      expect(r.json).toHaveBeenCalledWith({ error: "Not found" });
      expect(r.next).not.toHaveBeenCalled();
    }
  });

  it("leaves pages for the page catch-all", () => {
    for (const url of ["/", "/glyphs", "/apiary", "/papers/abc", "/docs?next=/api/x"]) {
      const r = run(url);
      expect(r.next).toHaveBeenCalledTimes(1);
      expect(r.status).not.toHaveBeenCalled();
    }
  });
});
