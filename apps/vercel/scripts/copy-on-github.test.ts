import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addWorkflowNotice, copyOnGitHub, copyVars } from "./copy-on-github.ts";

const embersWorkflow = readFileSync(new URL("../../worker/scripts/update-ember.yml", import.meta.url), "utf8");

/** What Vercel tells the production build of a copy that Deploy with Vercel made. */
const COPYS_BUILD = {
  VERCEL_ENV: "production",
  VERCEL_GIT_PROVIDER: "github",
  VERCEL_GIT_REPO_OWNER: "someone",
  VERCEL_GIT_REPO_SLUG: "my-ember",
  VERCEL_GIT_COMMIT_REF: "main",
};

describe("copyOnGitHub", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "ember-vercel-copy-"));
    write("apps/worker/scripts/update-ember.yml", embersWorkflow);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function write(file: string, text = ""): void {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }

  it("tells the Worker the copy's repository and branch, and which of Ember's workflows it has", () => {
    const vars = { GITHUB_REPOSITORY: "someone/my-ember", GIT_BRANCH: "main" };
    expect(copyVars(copyOnGitHub(COPYS_BUILD, root))).toEqual({ ...vars, UPDATE_WORKFLOW: "false", BETA_WORKFLOW: "false" });
    write(".github/workflows/update-ember.yml");
    expect(copyVars(copyOnGitHub(COPYS_BUILD, root))).toEqual({ ...vars, UPDATE_WORKFLOW: "true", BETA_WORKFLOW: "false" });
    write(".github/workflows/update-ember-beta.yml");
    expect(copyVars(copyOnGitHub(COPYS_BUILD, root))).toEqual({ ...vars, UPDATE_WORKFLOW: "true", BETA_WORKFLOW: "true" });
  });

  it.each([
    ["Vercel says nothing of it", {}],
    ["it's a preview", { ...COPYS_BUILD, VERCEL_ENV: "preview" }],
    ["it's on GitLab", { ...COPYS_BUILD, VERCEL_GIT_PROVIDER: "gitlab" }],
    ["it was deployed without git", { ...COPYS_BUILD, VERCEL_GIT_COMMIT_REF: "" }],
    ["it's of Ember's own repository", { ...COPYS_BUILD, VERCEL_GIT_REPO_OWNER: "NYLLON-SOFTWARE", VERCEL_GIT_REPO_SLUG: "ember" }],
    ["it's of Ember's own repository, by its old name", { ...COPYS_BUILD, VERCEL_GIT_REPO_OWNER: "nyllon-software", VERCEL_GIT_REPO_SLUG: "ember-cloudflare" }],
  ])("knows no copy when %s", (_, env) => {
    const copy = copyOnGitHub(env, root);
    expect(copy).toBeNull();
    expect(copyVars(copy)).toEqual({});
    expect(addWorkflowNotice(copy, root)).toBeNull();
  });

  it("links a copy without the Update Ember workflow to GitHub's editor with Ember's filled in", () => {
    const branch = "release/v1#stable";
    const notice = addWorkflowNotice(copyOnGitHub({ ...COPYS_BUILD, VERCEL_GIT_COMMIT_REF: branch }, root), root);
    const [says, link] = notice!.split("\n");
    expect(says).toContain("has no Update Ember workflow, which Deploy with Vercel leaves out");
    const editor = new URL(link!);
    expect(`${editor.origin}${editor.pathname}`).toBe("https://github.com/someone/my-ember/new/release/v1%23stable");
    expect(editor.searchParams.get("filename")).toBe(".github/workflows/update-ember.yml");
    expect(editor.searchParams.get("value")).toBe(embersWorkflow);

    write(".github/workflows/update-ember.yml");
    expect(addWorkflowNotice(copyOnGitHub(COPYS_BUILD, root), root)).toBeNull();
  });
});
