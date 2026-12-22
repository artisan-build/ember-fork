import { cookieValues, hostCookie, hostCookieName } from "./auth";
import type { Env } from "./env";
import { seal, unseal } from "./sealed";
import { MEMBERFUL_ROUND_TRIP_MS, type MemberfulMatch } from "./workspace";

// The Memberful account someone signed in to, with a code Ember emailed or on Memberful's page, whose
// email address someone here has already. The address alone doesn't connect the two, so the sign-in page
// asks for that person's password, and this browser keeps the account meanwhile, in a cookie sealed under
// SESSION_SECRET, for the password to connect it (`Workspace.connectMemberfulMatch`). Otherwise the
// password would sign them in and leave the accounts apart, and the next code would ask for it again.

const MATCH_COOKIE = "memberful_match";

/** The `Set-Cookie` that keeps `match` for as long as connecting an account on Memberful's page may take. */
export const memberfulMatchCookie = async (request: Request, env: Env, match: MemberfulMatch) =>
  hostCookie(request, MATCH_COOKIE, await seal(env.SESSION_SECRET, "memberful-match", JSON.stringify(match)), MEMBERFUL_ROUND_TRIP_MS / 1000);

/** The `Set-Cookie` that forgets it. */
export const expiredMemberfulMatchCookie = (request: Request) => hostCookie(request, MATCH_COOKIE, "", 0);

/** The match the request's cookie keeps, if it's still good and its email address is `emailAddress`, or else null. */
export async function memberfulMatchFor(request: Request, env: Env, emailAddress: string): Promise<MemberfulMatch | null> {
  const [sealed] = cookieValues(request, hostCookieName(request, MATCH_COOKIE));
  const opened = sealed ? await unseal(env.SESSION_SECRET, "memberful-match", sealed) : null;
  if (opened === null) return null;
  const match = JSON.parse(opened) as MemberfulMatch;
  return match.emailAddress === emailAddress && match.readAt >= Date.now() - MEMBERFUL_ROUND_TRIP_MS ? match : null;
}
