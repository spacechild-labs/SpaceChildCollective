import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("../storage", () => ({ storage: {} }));
import { apiNotFound } from "../api-not-found";
import { guardMutations } from "./auth";

/** The guard in front of a route, with Express's own loose matching and with the strict one the site now uses. */
function site(strict: boolean) {
  const app = express();
  if (strict) app.set("case sensitive routing", true);
  app.use(guardMutations);
  app.post("/api/papers", (_q, r) => { r.json({ reached: true }); });
  app.post("/api/auth/login", (_q, r) => { r.json({ reached: true }); });
  app.use(apiNotFound);
  return http.createServer(app);
}
describe.each([false, true])("anonymous changes are refused however the path is written (strict routing: %s)", (strict) => {
  const s = site(strict); let base = "";
  beforeAll(async () => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`; });
  afterAll(() => { s.close(); });
  it("401 for every spelling, sign-in stays open", async () => {
    for (const p of ["/api/papers", "/API/papers", "/Api/Papers", "/api/PAPERS", "/aPi/papers/"]) expect((await fetch(base + p, { method: "POST" })).status, p).toBe(401);
    expect((await fetch(`${base}/api/auth/login`, { method: "POST" })).status).toBe(200);
    expect((await fetch(`${base}/API/nope`)).status).toBe(404);
  });
});
