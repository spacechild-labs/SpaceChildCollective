import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawned: string[][] = [];
vi.mock("child_process", () => ({
  spawn: (cmd: string, args: string[]) => {
    spawned.push([cmd, ...args]);
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit("exit", 0);
    setImmediate(() => child.emit("spawn"));
    return child;
  },
}));

let rows: any[] = [];
vi.mock("../storage.js", () => ({
  storage: {
    getAllUsers: async () => rows.map((r) => ({ ...r })),
    getUser: async (id: string) => rows.find((r) => r.id === id),
    getUserByUsername: async (name: string) => rows.find((r) => r.username === name),
    createUser: async (u: any) => (rows.push({ ...u }), u),
    updateUser: async (id: string, patch: any) => Object.assign(rows.find((r) => r.id === id), patch),
  },
}));
vi.mock("../websocket.js", () => ({ connectionRegistry: { has: () => false } }));

import { AgentManager, BUILT_IN_AGENTS } from "./agent-manager";

const builtIn = BUILT_IN_AGENTS.map((a) => a.id);
const startedIds = () => spawned.map((s) => s[s.length - 1]);

describe("AgentManager", () => {
  beforeEach(() => {
    spawned.length = 0;
    delete process.env.PARALLEL_API_KEY;
    rows = [
      { id: "m1", username: "Kannaka", userType: "agent", mcpConnectionStatus: "online", mcpToken: "kept" },
      { id: "h1", username: "someone", userType: "human" },
    ];
  });

  it("runs only the built-in agents, never a member's agent account", async () => {
    const manager = new AgentManager();
    await manager.start();
    expect(startedIds()).toEqual(builtIn);
    await manager.stop();
  });

  it("leaves a member's token alone and clears a false online status", async () => {
    const manager = new AgentManager();
    await manager.start();
    expect(rows[0]).toMatchObject({ mcpToken: "kept", mcpConnectionStatus: "offline" });
    expect(rows[0].lastActiveAt).toBeUndefined();
    await manager.stop();
  });

  it("creates each built-in agent once", async () => {
    for (let i = 0; i < 2; i++) {
      const manager = new AgentManager();
      await manager.start();
      await manager.stop();
    }
    expect(rows.filter((r) => builtIn.includes(r.id))).toHaveLength(builtIn.length);
  });

  it("will not start a member's account on request, nor a person who took a built-in name", async () => {
    rows.push({ id: "h2", username: builtIn[0], userType: "human" });
    const manager = new AgentManager();
    await manager.start();
    await manager.restartAgent("m1");
    await manager.restartAgent("h2");
    expect(startedIds()).toEqual(builtIn.slice(1));
    await manager.stop();
  });
});
