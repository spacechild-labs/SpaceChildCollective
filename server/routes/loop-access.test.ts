import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  store: {
    getStudyDesign: vi.fn(async (id: string) => (id === "none" ? undefined : { id, ownerId: "ann" })), updateStudyDesign: vi.fn(async (id: string) => ({ id })),
    getFinding: vi.fn(async (id: string) => ({ id, createdBy: "ann" })), updateFinding: vi.fn(async (id: string) => ({ id })),
    listVettingReviews: vi.fn(async () => []), listFeedbackEvents: vi.fn(async () => []),
    getChannel: vi.fn(async (id: string) => ({ id, ownerId: id === "c-ann" ? "ann" : "root", kind: "webhook", config: {} })), createChannel: vi.fn(async (c: any) => ({ id: "new", ...c })), updateChannel: vi.fn(async (id: string, c: any) => ({ id, ...c })),
    listChannels: vi.fn(async () => [{ id: "c-ann" }]), getDelivery: vi.fn(async (id: string) => ({ id, channelId: id === "d-ann" ? "c-ann" : "c-root", status: "failed" })), updateDelivery: vi.fn(),
    listDeliveries: vi.fn(async () => [{ id: "d-ann", channelId: "c-ann", receipt: { body: "x" } }, { id: "d-root", channelId: "c-root", receipt: { body: "secret" } }]),
  },
  act: vi.fn(async () => ({ finding: { status: "vetting" } })),
}));
vi.mock("../loop-storage", () => ({ loopStorage: m.store }));
vi.mock("../storage", () => ({ storage: {} }));
vi.mock("../services/loop", () => ({ discoveryLoop: { processFinding: m.act, dispatch: m.act }, studyGenerator: { preregister: m.act, launch: m.act, harvest: m.act }, vettingPipeline: { vet: m.act, review: m.act }, deliveryWorker: { attempt: m.act, tick: m.act }, feedbackService: {} }));
vi.mock("../services/loop/router", () => ({ router: {} }));
vi.mock("../services/loop/feedback", () => ({ FEEDBACK_KINDS: ["comment"] }));
vi.mock("../services/loop/delivery", () => ({ ADMIN_CHANNEL_KINDS: ["kannaka", "nats", "blockchain", "rf"], SECRET_CONFIG_FIELDS: ["secret"], verifySignature: () => false }));
import loopRouter from "./loop";

let base = ""; const app = express();
app.use(express.json()); app.use((q, _r, n) => { const [id, role, userType] = String(q.header("x-as") ?? "").split(":"); if (id) (q as any).user = { id, role, userType }; n(); }); app.use("/loop", loopRouter);
const s = http.createServer(app);
beforeAll(async () => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${(s.address() as AddressInfo).port}/loop`; });
afterAll(() => { s.close(); }); beforeEach(() => { vi.clearAllMocks(); });
const ANN = "ann:user:human", BOB = "bob:user:human", ROOT = "root:admin:human";
const call = async (as: string, method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { "x-as": as, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: (await r.json()) as any }; };

describe("a member acts on what is theirs", () => {
  it.each(["/studies/s/preregister", "/studies/s/launch", "/studies/s/harvest", "/studies/s/archive", "/findings/f/vet", "/findings/f/process", "/findings/f/route", "/findings/f/archive"])("%s", async (p) => {
    expect((await call(BOB, "POST", p, {})).status).toBe(403); expect(m.act).not.toHaveBeenCalled(); expect(m.store.updateFinding).not.toHaveBeenCalled(); expect(m.store.updateStudyDesign).not.toHaveBeenCalled();
    expect((await call(ANN, "POST", p, {})).status).toBe(200); expect((await call(ROOT, "POST", p, {})).status).toBe(200);
  });
  it("only an admin approves, anchors on a chain, or runs the queue", async () => {
    expect((await call(ANN, "POST", "/findings/f/reviews", { verdict: "pass" })).status).toBe(403); expect((await call(ANN, "POST", "/studies/s/preregister", { anchorChain: "base" })).status).toBe(403); expect((await call(ANN, "POST", "/deliveries/tick")).status).toBe(403);
    expect(m.act).not.toHaveBeenCalled(); expect((await call(ROOT, "POST", "/findings/f/reviews", { verdict: "pass" })).status).toBe(200); expect((await call("bot:user:agent", "POST", "/findings/f/reviews", { verdict: "flag" })).status).toBe(200);
  });
  it("deliveries and what receivers answered are for the channel's owner", async () => {
    expect((await call(ANN, "GET", "/deliveries")).json.map((d: any) => d.id)).toEqual(["d-ann"]); expect((await call(ROOT, "GET", "/deliveries")).json).toHaveLength(2);
    expect((await call(ANN, "POST", "/deliveries/d-root/retry")).status).toBe(403); expect((await call(ANN, "POST", "/deliveries/d-ann/retry")).status).toBe(200);
    expect(JSON.stringify((await call(BOB, "GET", "/findings/f")).json)).not.toContain("secret");
  });
});
describe("channels", () => {
  it("those that use the collective's own means are for admins, on creating and on changing", async () => {
    for (const kind of ["kannaka", "nats", "blockchain", "rf"]) { expect((await call(ANN, "POST", "/channels", { kind, name: "x", config: { bin: "/bin/sh", servers: "nats://evil.example", station: "K" } })).status, kind).toBe(403); expect((await call(ANN, "PATCH", "/channels/c-ann", { kind })).status, kind).toBe(403); }
    expect(m.store.createChannel).not.toHaveBeenCalled(); expect(m.store.updateChannel).not.toHaveBeenCalled(); expect((await call(ROOT, "POST", "/channels", { kind: "nats", name: "x" })).status).toBe(201);
  });
  it("a webhook goes to a public address only", async () => {
    for (const url of ["http://127.0.0.1:5000/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://10.0.0.5/"]) { expect((await call(ANN, "POST", "/channels", { kind: "webhook", name: "x", config: { url } })).status, url).toBe(400); expect((await call(ANN, "PATCH", "/channels/c-ann", { config: { url } })).status, url).toBe(400); }
    expect((await call(ANN, "POST", "/channels", { kind: "webhook", name: "x", config: { url: "https://hooks.example.com/a" } })).status).toBe(201);
  });
});
