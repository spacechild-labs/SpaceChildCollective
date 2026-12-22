import { describeLinksContract } from "./links-contract";
import { MemoryLinkDb } from "./memory-links";

describeLinksContract("in memory", async () => {
  const db = new MemoryLinkDb();
  return {
    links: db.store,
    addUser: async (username, over) => db.addUser({ username, ...over }),
    change: async (id, over) => { Object.assign(db.users.get(id)!, over); },
    rows: async () => [...db.links.values()],
    hasUser: async (n) => [...db.users.values()].some((u) => u.username === n),
  };
});
