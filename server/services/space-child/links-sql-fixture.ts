// Test-side only.
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { spaceChildLinks, users } from "@shared/schema";
import { drizzleLinks } from "./links";
import type { LinkFixture } from "./links-contract";

export const MIGRATION = readFileSync(new URL("../../../migrations/0007_space_child_links.sql", import.meta.url), "utf8");

export function sqlFixture(db: any): LinkFixture {
  return {
    links: drizzleLinks(db),
    addUser: async (username, over) => (await db.insert(users)
      .values({ username, displayName: username, zkpCommitment: "x", userType: "human", ...over }).returning())[0],
    change: async (id, over) => { await db.update(users).set(over).where(eq(users.id, id)); },
    rows: () => db.select().from(spaceChildLinks),
    hasUser: async (n) => (await db.select().from(users).where(eq(users.username, n))).length > 0,
  };
}
