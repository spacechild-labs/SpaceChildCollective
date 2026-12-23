import { SC_APP_NAME, SC_ID_RE, spaceChildAuthUrl } from "./settings";

export interface SpaceChildPerson { id: string; email: string; displayName: string | null; mergedIds: string[] }

export type SignInProblem = "expired" | "busy" | "failed" | "unverified";
export class SignInError extends Error {
  constructor(readonly problem: SignInProblem) { super(problem); this.name = "SignInError"; }
}

export interface SpaceChildClient {
  /** Swaps a one-time code for the person it was made for. Throws SignInError. */
  person(code: string): Promise<SpaceChildPerson>;
}

/** The tokens live only inside person(): they are never returned, stored or logged. */
export class HttpSpaceChildClient implements SpaceChildClient {
  constructor(private readonly fetchImpl: typeof fetch = (...a) => fetch(...a), private readonly timeoutMs = 10_000) {}

  private async call(path: string, init: RequestInit): Promise<{ status: number; body: any }> {
    try {
      const res = await this.fetchImpl(`${spaceChildAuthUrl()}/api/space-child-auth${path}`, {
        ...init, redirect: "error", signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      let body: any = null;
      try { body = JSON.parse(text); } catch { /* not JSON: treated as an empty answer */ }
      return { status: res.status, body };
    } catch {
      throw new SignInError("busy");
    }
  }

  async person(code: string): Promise<SpaceChildPerson> {
    const token = await this.call("/sso/token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ code, subdomain: SC_APP_NAME }),
    });
    if (token.status === 401) throw new SignInError("expired");
    if (token.status === 429 || token.status >= 500) throw new SignInError("busy");
    const access = token.body?.access_token;
    if (token.status !== 200 || typeof access !== "string" || !access) throw new SignInError("failed");

    const profile = await this.call("/profile", { headers: { Authorization: `Bearer ${access}`, Accept: "application/json" } });
    if (profile.status === 429 || profile.status >= 500) throw new SignInError("busy");
    const p = profile.body;
    if (profile.status !== 200 || typeof p?.id !== "string" || !SC_ID_RE.test(p.id) || p.id !== token.body?.user?.id) {
      throw new SignInError("failed");
    }
    if (p.emailVerified !== true || typeof p.email !== "string" || !p.email) throw new SignInError("unverified");
    const merged: unknown[] = Array.isArray(p.mergedIds) ? p.mergedIds : [];
    // Oldest first, so the last 50 are the newest.
    const mergedIds = [...new Set(merged.filter((m): m is string => typeof m === "string" && SC_ID_RE.test(m) && m !== p.id))].slice(-50);
    const name = typeof p.displayName === "string" ? p.displayName.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120) : "";
    return { id: p.id, email: p.email, displayName: name || null, mergedIds };
  }
}
