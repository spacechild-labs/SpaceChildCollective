import { randomBytes } from "node:crypto";

export type SignInIntent = "signin" | "join";

export interface PendingSignIn {
  scUserId: string;
  mergedIds: string[];
  displayName: string | null;
  email: string;
  intent: SignInIntent;
  /** The research account a "join" is for. */
  boundUserId: string | null;
  returnTo: string;
}

const TTL_MS = 15 * 60 * 1000;

/**
 * People who proved a Space Child account but have no research account yet. Kept in this process's memory only: the
 * session store is in Postgres, and the person's address must never be written there. A restart means signing in again.
 */
export class PendingSignIns {
  private readonly items = new Map<string, PendingSignIn & { exp: number }>();
  constructor(private readonly now: () => number = () => Date.now(), private readonly max = 1000) {}

  private sweep(): void {
    // Insertion order is time order.
    for (const [id, p] of this.items) { if (p.exp > this.now()) break; this.items.delete(id); }
  }

  add(p: PendingSignIn): string {
    this.sweep();
    while (this.items.size >= this.max) this.items.delete(this.items.keys().next().value!);
    const id = randomBytes(32).toString("hex");
    this.items.set(id, { ...p, exp: this.now() + TTL_MS });
    return id;
  }

  get(id: string | undefined): PendingSignIn | undefined {
    this.sweep();
    return id ? this.items.get(id) : undefined;
  }

  delete(id: string | undefined): void {
    if (id) this.items.delete(id);
  }
}
