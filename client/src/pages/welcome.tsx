import { useEffect, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { secretProof } from "@/lib/ledger-form";
import { postJson, startHref } from "@/lib/space-child-view";

export interface PendingView { displayName: string | null; email: string; intent: "signin" | "join"; username: string | null; returnTo: string }
type Choice = "old" | "new" | null;

export interface WelcomeActions {
  join(username: string, password: string): void;
  create(username: string): void;
  notYou(): void;
  otherAccount(): void;
}

export function WelcomeView({ pending, busy, error, actions, initialChoice = null }: {
  pending: PendingView; busy: boolean; error: string | null; actions: WelcomeActions; initialChoice?: Choice;
}) {
  const [choice, setChoice] = useState<Choice>(initialChoice);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const joining = pending.intent === "join";
  const submit = (fn: () => void) => (e: FormEvent) => { e.preventDefault(); if (!busy) fn(); };

  const passwordBox = (
    <div className="space-y-1">
      <Label htmlFor="password">{joining ? `Password for ${pending.username} on this site` : "Password on this site"}</Label>
      <Input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} data-testid="input-password" />
    </div>
  );
  const usernameBox = (label: string) => (
    <div className="space-y-1">
      <Label htmlFor="username">{label}</Label>
      <Input id="username" autoComplete="username" autoCapitalize="none" required minLength={choice === "new" ? 3 : 1} maxLength={64} value={username} onChange={(e) => setUsername(e.target.value)} data-testid="input-username" />
    </div>
  );

  return (
    <Card className="w-full max-w-lg">
      <CardHeader>
        <CardTitle className="font-display text-2xl font-light break-words">
          {joining ? "Join your two accounts" : `Hello${pending.displayName ? ` ${pending.displayName}` : ""}.`}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="rounded-md bg-muted p-3 text-sm">
          <p className="break-words">Space Child account: <strong>{pending.email}</strong></p>
          <button type="button" className="mt-1 underline" disabled={busy} onClick={actions.notYou} data-testid="button-not-you">Not you? Use another account</button>
        </div>

        {error && <p role="alert" className="text-sm text-destructive" data-testid="text-error">{error}</p>}

        {joining ? (
          <form className="space-y-4" onSubmit={submit(() => actions.join(pending.username ?? "", password))}>
            <p className="break-words">
              You are signed in here as <strong>{pending.username}</strong>. Join it to the Space Child account <strong>{pending.email}</strong>?
              Whoever can sign in to that Space Child account will be able to open this one.
            </p>
            {passwordBox}
            <Button type="submit" className="w-full" disabled={busy} data-testid="button-join">Join them</Button>
            <button type="button" className="text-sm underline" disabled={busy} onClick={actions.otherAccount} data-testid="button-other-account">Use a different account</button>
          </form>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Button type="button" variant={choice === "old" ? "default" : "outline"} className="h-auto whitespace-normal py-3" aria-pressed={choice === "old"} onClick={() => setChoice("old")} data-testid="button-have-account">I already have an account here</Button>
              <Button type="button" variant={choice === "new" ? "default" : "outline"} className="h-auto whitespace-normal py-3" aria-pressed={choice === "new"} onClick={() => setChoice("new")} data-testid="button-new-here">I am new here</Button>
            </div>
            {choice === "old" && (
              <form className="space-y-4" onSubmit={submit(() => actions.join(username, password))}>
                <p className="text-sm text-muted-foreground">Your records and keys stay as they are. After this, Space Child opens the same account.</p>
                {usernameBox("Username")}
                {passwordBox}
                <Button type="submit" className="w-full" disabled={busy} data-testid="button-join">Join them</Button>
              </form>
            )}
            {choice === "new" && (
              <form className="space-y-4" onSubmit={submit(() => actions.create(username))}>
                {usernameBox("Pick a username")}
                <p className="text-sm text-muted-foreground">Everyone can see this name next to what you file. Your Space Child name and address are not shown. Use letters, digits, "_", "." or "-", at least 3.</p>
                <Button type="submit" className="w-full" disabled={busy} data-testid="button-create">Make my account</Button>
              </form>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function ExpiredView() {
  return (
    <Card className="w-full max-w-lg">
      <CardHeader><CardTitle className="font-display text-2xl font-light">This page has expired</CardTitle></CardHeader>
      <CardContent><a href="/auth" className="underline" data-testid="link-sign-in">Sign in again</a></CardContent>
    </Card>
  );
}

export default function Welcome() {
  const [pending, setPending] = useState<PendingView | "loading" | "gone" | "error">("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/auth/space-child/pending", { credentials: "include", cache: "no-store" })
      .then(async (r) => setPending(r.ok ? await r.json() : r.status === 404 ? "gone" : "error"))
      .catch(() => setPending("error"));
  }, []);

  if (pending === "loading") return <Frame><Loader2 className="h-8 w-8 animate-spin" aria-label="Loading" /></Frame>;
  if (pending === "gone") return <Frame><ExpiredView /></Frame>;
  if (pending === "error") return <Frame><p>The site is not answering. Reload the page to try again.</p></Frame>;

  const go = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      // A full page load, so the whole app sees who is signed in now.
      window.location.assign(await fn());
    } catch (e: any) {
      if (e?.gone) setPending("gone"); else setError(e?.message ?? "Something went wrong. Try again.");
      setBusy(false);
    }
  };
  const base = "/api/auth/space-child";
  const actions: WelcomeActions = {
    join: (username, password) => void go(async () => (await postJson<{ returnTo: string }>(`${base}/join`, { username, zkProof: await secretProof(password) })).returnTo),
    create: (username) => void go(async () => (await postJson<{ returnTo: string }>(`${base}/create`, { username })).returnTo),
    notYou: () => void go(async () => {
      await postJson(`${base}/cancel`);
      return startHref({ intent: pending.intent, returnTo: pending.returnTo, switchPerson: true });
    }),
    otherAccount: () => void go(async () => {
      await postJson(`${base}/cancel`);
      await postJson("/api/auth/logout");
      return startHref({ intent: "signin", returnTo: pending.returnTo });
    }),
  };
  return <Frame><WelcomeView pending={pending} busy={busy} error={error} actions={actions} /></Frame>;
}

function Frame({ children }: { children: React.ReactNode }) {
  return <main className="dark flex min-h-screen items-center justify-center bg-background p-4 text-foreground">{children}</main>;
}
