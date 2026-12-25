import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
vi.mock("../storage", () => ({ storage: {} }));
import * as seo from "./seo";

const app = express(); app.use("/seo", ((seo as any).default ?? (seo as any).router) as any);
const s = http.createServer(app); let base = "";
beforeAll(async () => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${(s.address() as AddressInfo).port}/seo`; });
afterAll(() => { s.close(); });
const X = encodeURIComponent('"><script>alert(1)</script>');
it.each([`/meta-tags/spacechild?path=${X}`, `/meta-tags/spacechild?type=article${X}`, `/meta-tags/spacechild?pageTitle=${encodeURIComponent("</script><script>alert(1)</script>")}`, ...["url", "imageUrl", "type", "title", "twitterCardType"].map((k) => `/social-tags?${k}=${X}`)])("%s comes back as text, and could not run", async (p) => {
  const r = await fetch(base + p), t = await r.text();
  expect(r.status).toBe(200); expect(t).not.toContain("<script>alert"); expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
});
