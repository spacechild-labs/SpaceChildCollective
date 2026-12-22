/** Plain words for ?sso=<code> on /auth and /settings. Unknown codes show nothing. */
const AUTH_NOTICES: Record<string, string> = {
  off: "Space Child sign-in is switched off right now. Use your username and password.",
  expired: "That sign-in took too long. Try again.",
  declined: "You did not finish signing in.",
  busy: "Space Child is not answering. Try again in a minute.",
  unverified: "Confirm your email address at spacechild.love first, then try again.",
  agent: "That account belongs to an agent. People cannot sign in to it this way.",
  privileged: "That account has admin, release or invite rights here. Sign in to it with your username and password.",
  failed: "Sign-in did not work. Try again.",
};
const SETTINGS_NOTICES: Record<string, string> = {
  joined: "Your accounts are joined.",
  other_account: "That Space Child account already opens a different account here.",
  privileged: "This account has admin, release or invite rights here, so it cannot be joined to Space Child. It is opened with its username and password only.",
  account_linked: "This account is already joined to another Space Child account. Disconnect it first.",
};

const notice = (table: Record<string, string>, search: string): string | null => {
  const code = new URLSearchParams(search).get("sso");
  return code && Object.prototype.hasOwnProperty.call(table, code) ? table[code] : null;
};
export const authNotice = (search: string) => notice(AUTH_NOTICES, search);
export const settingsNotice = (search: string) => notice(SETTINGS_NOTICES, search);

/** A server address, so use it in a plain <a href>, not a client-side link. */
export function startHref(opts: { intent: "signin" | "join"; returnTo?: string; switchPerson?: boolean }): string {
  const q = new URLSearchParams({ intent: opts.intent });
  if (opts.returnTo && opts.returnTo !== "/") q.set("return", opts.returnTo);
  if (opts.switchPerson) q.set("switch", "1");
  return `/api/auth/space-child/start?${q}`;
}

/** POST as JSON. Throws an Error with the server's own words. `gone` is true when the sign-in has expired. */
export async function postJson<T>(url: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(url, {
    method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.message ?? "Something went wrong. Try again."), { gone: res.status === 410 });
  return data as T;
}
