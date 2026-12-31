// Which copy of Ember on GitHub Vercel builds, for the Worker to tell General's release card, which then
// links to running the copy's Update Ember workflow, or to adding it, as a deploy to Cloudflare has it do
// (apps/worker/scripts/deploy.ts). Deploy with Vercel's copy has no workflows, as Deploy to Cloudflare's
// has none, and without that one nothing offers it Ember's releases, so the build says how to add it.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The repository's root. */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** Ember's own repository, by its name now and the one it had before (lowercase), which is no copy. */
const EMBER_REPOSITORIES = new Set(["nyllon-software/ember", "nyllon-software/ember-cloudflare"]);
/** The workflow that offers a copy Ember's releases, and the one that brings it Ember's newest beta (docs/self-hosting.md#updating). */
const UPDATE_WORKFLOW = ".github/workflows/update-ember.yml";
const BETA_WORKFLOW = ".github/workflows/update-ember-beta.yml";
/** Ember's Update Ember workflow, which a copy keeps outside `.github`. */
const EMBERS_UPDATE_WORKFLOW = "apps/worker/scripts/update-ember.yml";

export interface CopyOnGitHub {
  /** Its `owner/name`. */
  readonly repository: string;
  /** The branch that production deploys. */
  readonly branch: string;
  /** Whether it has the Update Ember workflow, and the beta workflow. */
  readonly workflow: boolean;
  readonly betaWorkflow: boolean;
}

/**
 * The copy that Vercel says it builds for production, checked out at `root`, or null for any other build: a
 * preview, one that Vercel didn't take from GitHub, or one of Ember's own repository.
 */
export function copyOnGitHub(env: NodeJS.ProcessEnv, root = ROOT): CopyOnGitHub | null {
  const { VERCEL_ENV, VERCEL_GIT_PROVIDER, VERCEL_GIT_REPO_OWNER, VERCEL_GIT_REPO_SLUG, VERCEL_GIT_COMMIT_REF: branch } = env;
  if (VERCEL_ENV !== "production" || VERCEL_GIT_PROVIDER !== "github") return null;
  if (!VERCEL_GIT_REPO_OWNER || !VERCEL_GIT_REPO_SLUG || !branch) return null;
  const repository = `${VERCEL_GIT_REPO_OWNER}/${VERCEL_GIT_REPO_SLUG}`;
  if (EMBER_REPOSITORIES.has(repository.toLowerCase())) return null;
  const has = (file: string) => existsSync(path.join(root, file));
  return { repository, branch, workflow: has(UPDATE_WORKFLOW), betaWorkflow: has(BETA_WORKFLOW) };
}

/** What the Worker is told of `copy`, as its settings (apps/worker/src/releases.ts). */
export function copyVars(copy: CopyOnGitHub | null): Record<string, string> {
  if (!copy) return {};
  return {
    GITHUB_REPOSITORY: copy.repository,
    GIT_BRANCH: copy.branch,
    UPDATE_WORKFLOW: String(copy.workflow),
    BETA_WORKFLOW: String(copy.betaWorkflow),
  };
}

/**
 * How to add the Update Ember workflow to `copy`: a link to GitHub's editor with Ember's filled in, ready to
 * commit, on a line of its own to copy, as the whole workflow makes it long. Null for a copy that has it.
 */
export function addWorkflowNotice(copy: CopyOnGitHub | null, root = ROOT): string | null {
  if (!copy || copy.workflow) return null;
  // A branch's name may hold what a link can't, such as `#`, so each of its parts goes in encoded.
  const branch = copy.branch.split("/").map(encodeURIComponent).join("/");
  const value = readFileSync(path.join(root, EMBERS_UPDATE_WORKFLOW), "utf8");
  const editor = `https://github.com/${copy.repository}/new/${branch}?${new URLSearchParams({ filename: UPDATE_WORKFLOW, value })}`;
  return `This copy of Ember has no Update Ember workflow, which Deploy with Vercel leaves out, so nothing offers it Ember's new releases. To have each come as a pull request, commit the workflow in GitHub's editor, which this link opens with it filled in:\n${editor}`;
}
