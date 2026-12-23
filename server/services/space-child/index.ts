// Production wiring. Tests never import this file (it opens the real database handle).
import { db } from "../../db";
import { HttpSpaceChildClient } from "./client";
import { drizzleLinks } from "./links";

export const spaceChildLinks = drizzleLinks(db);
export const spaceChildClient = new HttpSpaceChildClient();
