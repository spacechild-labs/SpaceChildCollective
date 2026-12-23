import { useEffect, useState, type FormEvent } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { secretProof } from "@/lib/ledger-form";
import { postJson, settingsNotice, startHref } from "@/lib/space-child-view";

/** `siteSignIn` false: the account has admin, release or invite rights, so Space Child sign-in does not open it on this site. */
export interface SpaceChildStatus { connected: boolean; linkedAt: string | null; otherAccount: string | null; siteSignIn?: boolean }

export function SpaceChildCardView({ status, canConnect, notice, error, busy, asking, onAsk, onDisconnect }: {
  status: SpaceChildStatus; canConnect: boolean; notice: string | null; error: string | null; busy: boolean; asking: boolean;
  onAsk(open: boolean): void; onDisconnect(password: string): void;
}) {
  const [password, setPassword] = useState("");
  const submit = (e: FormEvent) => { e.preventDefault(); if (!busy) onDisconnect(password); };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Space Child</CardTitle>
        <CardDescription>Use one Space Child account to sign in here and in the app builder.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {notice && <p role="status" className="text-sm" data-testid="text-sso-notice">{notice}</p>}
        {status.otherAccount && (
          <p role="status" className="text-sm break-words" data-testid="text-other-account">
            Your other account {status.otherAccount} is still there. Its password still works if it had one.
          </p>
        )}
        {status.siteSignIn === false && (
          <p className="text-sm text-muted-foreground" data-testid="text-site-sign-in-off">
            This account has admin, release or invite rights here, so Space Child sign-in does not open it on this site: keep
            using your username and password. Once connected, the SCRC button in the app builder works with it, as a plain member.
          </p>
        )}
        {status.connected ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="font-medium">Connected</p>
              {!asking && <Button variant="outline" onClick={() => onAsk(true)} data-testid="button-disconnect-space-child">Disconnect</Button>}
            </div>
            {asking && (
              <form className="space-y-3" onSubmit={submit}>
                <p className="text-sm text-muted-foreground">
                  After this, only your username and password open this account. Everyone else signed in to it is signed out.
                  If you never had a password here, ask an admin to set one first.
                </p>
                <div className="space-y-1">
                  <Label htmlFor="disconnect-password">Your password on this site</Label>
                  <Input id="disconnect-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
                </div>
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <div className="flex gap-2">
                  <Button type="submit" variant="destructive" disabled={busy}>Disconnect</Button>
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => onAsk(false)}>Cancel</Button>
                </div>
              </form>
            )}
          </>
        ) : canConnect ? (
          <Button asChild variant="outline"><a href={startHref({ intent: "join", returnTo: "/settings" })} data-testid="button-connect-space-child">Connect Space Child</a></Button>
        ) : (
          <p className="text-sm text-muted-foreground">Space Child sign-in is switched off right now.</p>
        )}
      </CardContent>
    </Card>
  );
}

export function SpaceChildCard({ search }: { search: string }) {
  const [status, setStatus] = useState<SpaceChildStatus | null>(null);
  const [canConnect, setCanConnect] = useState(true);
  const [notice, setNotice] = useState(() => settingsNotice(search));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    const get = (url: string) => fetch(url, { credentials: "include", cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    void get("/api/auth/space-child/status").then(setStatus);
    void get("/api/auth/options").then((o) => { if (o) setCanConnect(Boolean(o.spaceChild)); });
  }, []);
  if (!status) return null;

  const disconnect = async (password: string) => {
    setBusy(true);
    setError(null);
    try {
      await postJson("/api/auth/space-child/unlink", { zkProof: await secretProof(password) });
      setStatus({ connected: false, linkedAt: null, otherAccount: null });
      setAsking(false);
      setNotice("Disconnected.");
    } catch (e: any) {
      setError(e?.message ?? "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return <SpaceChildCardView {...{ status, canConnect, notice, error, busy, asking }} onAsk={(o) => { setAsking(o); setError(null); }} onDisconnect={disconnect} />;
}
