/** Space Child sign-in is on unless SPACE_CHILD_SIGNIN=off. */
export const spaceChildSigninOn = () => process.env.SPACE_CHILD_SIGNIN?.trim().toLowerCase() !== "off";
/** New accounts with a password are open unless PASSWORD_SIGNUP=off. Signing in with a password is never affected. */
export const passwordSignupOpen = () => process.env.PASSWORD_SIGNUP?.trim().toLowerCase() !== "off";

export const SC_ID_RE = /^[0-9A-Za-z-]{1,64}$/;
/** The name this site is registered under at the sign-in service. */
export const SC_APP_NAME = "spacechild-collective";

export function spaceChildAuthUrl(): string {
  return (process.env.SPACE_CHILD_AUTH_URL?.trim() || "https://spacechild.love").replace(/\/+$/, "");
}
