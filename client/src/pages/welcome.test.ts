import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SpaceChildCardView } from "@/components/space-child-card";
import { authNotice, settingsNotice, startHref } from "@/lib/space-child-view";
import { ExpiredView, WelcomeView, type PendingView } from "./welcome";

const none = () => undefined;
const actions = { join: none, create: none, notYou: none, otherAccount: none };
const base: PendingView = { displayName: "Cleo", email: "cleo@example.test", intent: "signin", username: null, returnTo: "/" };
const page = (p: Partial<PendingView>, initialChoice: "old" | "new" | null = null, error: string | null = null) =>
  renderToStaticMarkup(createElement(WelcomeView, { pending: { ...base, ...p }, busy: false, error, actions, initialChoice })).replace(/<\/?strong>/g, "");

describe("the welcome page", () => {
  it("a new visitor sees whose account it is and two choices, the old account first", () => {
    const html = page({});
    expect(html).toContain("Hello Cleo.");
    expect(html).toContain("Space Child account: cleo@example.test");
    expect(html).toContain("Not you? Use another account");
    expect(html.indexOf("I already have an account here")).toBeLessThan(html.indexOf("I am new here"));
    expect(html).not.toContain("type=\"password\"");
  });

  it("each choice asks only for what it needs", () => {
    expect(page({}, "old")).toContain("Your records and keys stay as they are");
    expect(page({}, "old")).toContain("type=\"password\"");
    expect(page({}, "new")).toContain("Pick a username");
    expect(page({}, "new")).toContain("Your Space Child name and address are not shown.");
    expect(page({}, "new")).not.toContain("type=\"password\"");
  });

  it("a signed-in member is asked to join that account, with the address and the consequence spelled out", () => {
    const html = page({ intent: "join", username: "nora" });
    expect(html).toContain("You are signed in here as nora. Join it to the Space Child account cleo@example.test?");
    expect(html).toContain("Whoever can sign in to that Space Child account will be able to open this one.");
    expect(html).toContain("Use a different account");
    expect(html).not.toContain("I am new here");
  });

  it("shows names as text and errors out loud", () => {
    expect(page({ displayName: "<img src=x>" })).toContain("&lt;img");
    expect(page({}, "old", "That did not match.")).toContain("role=\"alert\"");
    expect(renderToStaticMarkup(createElement(ExpiredView))).toContain("This page has expired");
  });
});

describe("the settings card", () => {
  const card = (over: Record<string, unknown>) => renderToStaticMarkup(createElement(SpaceChildCardView, {
    status: { connected: false, linkedAt: null, otherAccount: null }, canConnect: true, notice: null, error: null, busy: false, asking: false, onAsk: none, onDisconnect: none, ...over,
  } as any));
  it("offers to connect, or to disconnect with the password", () => {
    expect(card({})).toContain("/api/auth/space-child/start?intent=join&amp;return=%2Fsettings");
    const on = { connected: true, linkedAt: null, otherAccount: "omar" };
    expect(card({ status: on })).toContain("Your other account omar is still there. Its password still works if it had one.");
    expect(card({ status: on, asking: true })).toContain("If you never had a password here, ask an admin to set one first.");
    expect(card({ canConnect: false })).not.toContain("href=");
  });
});

describe("notices and links", () => {
  it("knows its codes and shows nothing for others", () => {
    expect(authNotice("?sso=busy")).toBe("Space Child is not answering. Try again in a minute.");
    expect(settingsNotice("sso=joined")).toBe("Your accounts are joined.");
    for (const s of ["", "?sso=nope", "?sso=constructor", "?sso=<b>"]) expect(authNotice(s)).toBeNull();
  });
  it("builds the start address", () => {
    expect(startHref({ intent: "signin" })).toBe("/api/auth/space-child/start?intent=signin");
    expect(startHref({ intent: "join", returnTo: "/settings", switchPerson: true })).toBe("/api/auth/space-child/start?intent=join&return=%2Fsettings&switch=1");
  });
});
