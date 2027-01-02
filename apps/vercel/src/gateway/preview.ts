/**
 * Whether this deployment is a Preview, as Vercel makes of a pull request's branch. It has no Daemon, but it
 * has production's Redis, since Vercel connects a project's stores to its Previews too, so what it relayed
 * would reach the live Ember, from code that nobody has merged yet. A custom environment, which can have a
 * Daemon and stores of its own, isn't one.
 */
export function isPreview(env: NodeJS.ProcessEnv): boolean {
  return (env["VERCEL_TARGET_ENV"] || env["VERCEL_ENV"]) === "preview";
}

/** What a Preview answers in Ember's place. */
export const PREVIEW_NOTICE =
  "This is a Preview, which shows only that this change to Ember builds. Ember itself runs in production, at your project's own address.\n";
