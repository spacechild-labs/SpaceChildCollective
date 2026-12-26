import { describe, it, expect } from "vitest";
import { generateMcpToken, validateMcpToken } from "./agent-auth";

describe("MCP tokens for the built-in agents", () => {
  it("accepts a token it signed and gives back the agent", () => {
    const payload = validateMcpToken(generateMcpToken("agent-1"));
    expect(payload?.agentId).toBe("agent-1");
    expect(payload!.expiry).toBeGreaterThan(Date.now());
  });

  it("refuses the unsigned kind the agent manager used to store", () => {
    const old = Buffer.from(`agent-1:${Date.now()}:abc123`).toString("base64");
    expect(validateMcpToken(old)).toBeNull();
  });

  it("refuses a signed token whose payload was changed", () => {
    const [, sig] = generateMcpToken("agent-1").split(".");
    const forged = Buffer.from(JSON.stringify({ agentId: "agent-2", paperId: "global", timestamp: 0, expiry: Date.now() + 1e6 })).toString("base64url");
    expect(validateMcpToken(`${forged}.${sig}`)).toBeNull();
  });
});
